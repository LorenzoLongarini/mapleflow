import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import sharp from "sharp";
import { EditorSession } from "../src/app/editorSession.js";
import { ProjectStore } from "../src/app/projectStore.js";
import { ffmpegBinary } from "../src/media/binaries.js";

const execFileAsync = promisify(execFile);

async function tempDir(name: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `mapleflow-guards-${name}-`));
}

async function pngBytes(): Promise<Buffer> {
  return sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 120, b: 220 } } }).png().toBuffer();
}

/** Serves one handler on a free local port for the duration of `work`. */
async function withHttpServer(
  handler: http.RequestListener,
  work: (origin: string) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await work(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("a URL import refuses an oversized file without downloading it", async () => {
  const root = await tempDir("url-limit");
  try {
    const store = await ProjectStore.open(path.join(root, "Url.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    let bytesSent = 0;
    await withHttpServer((request, response) => {
      if (request.url === "/declared.mp4") {
        // Announces 500 MB and would keep sending for as long as anyone listens.
        response.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": String(500 * 1024 * 1024) });
        response.write(Buffer.alloc(64 * 1024));
        bytesSent += 64 * 1024;
        return;
      }
      // No announced length: the limit has to be enforced while reading.
      response.writeHead(200, { "Content-Type": "video/mp4" });
      const chunk = Buffer.alloc(4 * 1024 * 1024);
      const send = () => {
        while (!response.destroyed && bytesSent < 400 * 1024 * 1024) {
          bytesSent += chunk.length;
          if (!response.write(chunk)) {
            response.once("drain", send);
            return;
          }
        }
        if (!response.destroyed) response.end();
      };
      send();
    }, async (origin) => {
      await assert.rejects(session.importMedia({ source: { url: `${origin}/declared.mp4` } }), /100 MB/);
      bytesSent = 0;
      await assert.rejects(session.importMedia({ source: { url: `${origin}/streamed.mp4` } }), /100 MB/);
      assert.ok(bytesSent < 200 * 1024 * 1024, `the download went on for ${Math.round(bytesSent / 1024 / 1024)} MB`);
    });
    assert.equal(store.manifest.entries.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a URL whose file name holds a stray percent sign still imports", async () => {
  const root = await tempDir("url-name");
  try {
    const store = await ProjectStore.open(path.join(root, "Name.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    const image = await pngBytes();
    await withHttpServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(image.length) });
      response.end(image);
    }, async (origin) => {
      await session.importMedia({ source: { url: `${origin}/50%off.png` } });
    });
    assert.equal(store.manifest.entries.length, 1);
    assert.equal(store.manifest.entries[0].name, "50%off");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("picture effects are stored on the picture, never on the audio linked to it", async () => {
  const root = await tempDir("effects");
  try {
    const store = await ProjectStore.open(path.join(root, "Effects.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    const videoPath = path.join(root, "take.mp4");
    await execFileAsync(ffmpegBinary(), [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "color=c=green:s=160x90:r=10:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-pix_fmt", "yuv420p", "-shortest", videoPath
    ]);
    const imported = await session.importMedia({ source: { path: videoPath } });
    const added = await session.addClips({ entries: [{ mediaRef: imported.mediaRef, startFrame: 0, durationFrames: 10 }] });
    const clipIds = added.addedClipIds as string[];
    assert.equal(clipIds.length, 2, "the video brings its linked audio");

    // A selection in the editor always includes the linked audio clip.
    const blurred = await session.applyEffect({ clipIds, type: "blur", params: { radius: 6 } });
    assert.equal((blurred.clipIds as string[]).length, 1);
    await session.applyColor({ clipIds, contrast: 1.2 });
    const clips = store.timeline.tracks.flatMap((track) => track.clips);
    const video = clips.find((clip) => clip.mediaType === "video")!;
    const audio = clips.find((clip) => clip.mediaType === "audio")!;
    assert.deepEqual(video.effects?.map((effect) => effect.type).sort(), ["blur", "color"]);
    assert.equal(audio.effects, undefined);

    await assert.rejects(session.applyEffect({ clipIds: [audio.id], type: "blur" }), /not to audio/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("restoring the recovery copy takes its turn with other edits and tells open views to reload", async () => {
  const root = await tempDir("recovery");
  try {
    const store = await ProjectStore.open(path.join(root, "Recover.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    await session.addTracks({ type: "video" });
    await session.addTracks({ type: "audio" });
    assert.equal((await session.getProjectRecovery()).available, true);

    const revisionBefore = session.getProjectInfo().revision as number;
    // Sent together, as a UI click and an assistant edit can be.
    const [restored] = await Promise.all([session.restoreProjectRecovery(), session.addTracks({ type: "text" })]);
    assert.equal(restored.status, "restored");
    assert.ok((session.getProjectInfo().revision as number) > revisionBefore + 1, "the restore itself must bump the revision");

    // The restore ran first and the edit after it, on the restored project:
    // one video track from the recovery copy plus the new text track.
    assert.deepEqual(store.timeline.tracks.map((track) => track.type).sort(), ["text", "video"]);
    const reopened = await ProjectStore.open(path.join(root, "Recover.mapleflow"));
    assert.deepEqual(reopened.timeline.tracks.map((track) => track.type).sort(), ["text", "video"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
