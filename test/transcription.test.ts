import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readCachedTranscript, transcriptCachePath, writeCachedTranscript } from "../src/media/transcriptCache.js";
import { listWhisperModels } from "../src/media/whisperServer.js";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");

async function withUserData(work: (directory: string) => Promise<void>): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-transcription-"));
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = directory;
  try {
    await work(directory);
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await fs.rm(directory, { recursive: true, force: true });
  }
}

test("a transcript is cached per file, window, language and model", async () => {
  await withUserData(async (userData) => {
    // Any stable file outside the temp directory stands in for a media file;
    // the checkout itself may live in temp, the Node binary does not.
    const request = { filePath: process.execPath, endpoint: "local", model: "tiny" };
    const cachePath = await transcriptCachePath(request);
    assert.ok(cachePath?.startsWith(path.join(userData, "MapleFlow", "cache", "transcripts")));
    assert.equal(await transcriptCachePath(request), cachePath, "the same request maps to the same entry");

    assert.notEqual(await transcriptCachePath({ ...request, model: "base" }), cachePath);
    assert.notEqual(await transcriptCachePath({ ...request, language: "it" }), cachePath);
    assert.notEqual(await transcriptCachePath({ ...request, startSeconds: 5 }), cachePath);
    assert.notEqual(await transcriptCachePath({ ...request, durationSeconds: 20 }), cachePath);

    assert.equal(await readCachedTranscript(cachePath), undefined);
    const transcript = { language: "it", segments: [{ start: 0, end: 1, text: "Ciao" }], fullText: "Ciao" };
    await writeCachedTranscript(cachePath, transcript);
    assert.deepEqual(await readCachedTranscript(cachePath), transcript);
  });
});

test("temporary mixes and missing files are never cached", async () => {
  await withUserData(async (userData) => {
    const mix = path.join(userData, "selection.wav");
    await fs.writeFile(mix, "RIFF");
    assert.equal(await transcriptCachePath({ filePath: mix, endpoint: "local", model: "tiny" }), undefined);
    assert.equal(
      await transcriptCachePath({ filePath: path.join(repoRoot, "missing.wav"), endpoint: "local", model: "tiny" }),
      undefined
    );
    await writeCachedTranscript(undefined, { fullText: "ignored" });
    assert.equal(await readCachedTranscript(undefined), undefined);
  });
});

test("no speech model ships with the app, and exactly one is recommended", async () => {
  await withUserData(async () => {
    const models = await listWhisperModels("large-v3-turbo-q5_0");
    assert.equal(models.some((model) => model.installed), false);
    assert.deepEqual(models.filter((model) => model.recommended).map((model) => model.id), ["large-v3-turbo-q5_0"]);
    assert.equal(models.find((model) => model.active)?.id, "large-v3-turbo-q5_0");
  });
});
