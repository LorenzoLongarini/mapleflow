// Regenerates the README screenshots from a synthetic demo project.
//
//   npm run build
//   npx electron scripts/screenshots.mjs
//
// The footage is generated with FFmpeg, so the images contain nobody's video.
// Like the smoke test, the run is sandboxed: settings go to a temp directory
// and the companion MCP endpoint is never started.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { app, BrowserWindow } from "electron";

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const load = (modulePath) => import(pathToFileURL(path.join(root, "dist", "src", modulePath)).href);

const sandbox = mkdtempSync(path.join(os.tmpdir(), "mapleflow-screenshots-"));
process.env.LOCALAPPDATA = path.join(sandbox, "localappdata");
mkdirSync(process.env.LOCALAPPDATA, { recursive: true });
app.setPath("userData", path.join(sandbox, "electron"));

const scenes = [
  { name: "Harbour at dawn", colors: ["0x10203f", "0xff7a59", "0xffd166"], seed: 7 },
  { name: "Old town", colors: ["0x0b3d3a", "0x2ec4b6", "0xf6f1d1"], seed: 21 },
  { name: "Night market", colors: ["0x2b1055", "0xd946ef", "0xfb7185"], seed: 40 }
];

app.whenReady().then(async () => {
  let exitCode = 0;
  try {
    await capture();
  } catch (error) {
    console.error(error);
    exitCode = 1;
  } finally {
    await fs.rm(sandbox, { recursive: true, force: true }).catch(() => undefined);
    app.exit(exitCode);
  }
});

async function capture() {
  const { ffmpegBinary } = await load("media/binaries.js");
  const { ProjectStore } = await load("app/projectStore.js");
  const { EditorSession } = await load("app/editorSession.js");
  const { startMapleFlowUiServer } = await load("ui/server.js");
  const ffmpeg = (args) => run(ffmpegBinary(), ["-y", "-hide_banner", "-loglevel", "error", ...args]);

  const footage = [];
  for (const scene of scenes) {
    const file = path.join(sandbox, `${scene.name}.mp4`);
    const [c0, c1, c2] = scene.colors;
    await ffmpeg([
      "-f", "lavfi", "-i", `gradients=s=1280x720:r=30:d=6:n=3:c0=${c0}:c1=${c1}:c2=${c2}:seed=${scene.seed}:speed=0.02`,
      "-f", "lavfi", "-i", `anoisesrc=d=6:c=pink:a=0.5:seed=${scene.seed},tremolo=f=2.5:d=0.95,lowpass=f=1800`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", file
    ]);
    footage.push(file);
  }
  const music = path.join(sandbox, "Music bed.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=f=196:d=18,tremolo=f=0.4:d=0.6", music]);

  const store = await ProjectStore.open(path.join(sandbox, "Demo.mapleflow"), { createIfMissing: true });
  const session = new EditorSession(store);
  await session.setProjectSettings({ fps: 30, width: 1920, height: 1080 });

  let cursor = 0;
  for (const file of footage) {
    const { mediaRef } = await session.importMedia({ source: { path: file } });
    await session.addClips({ entries: [{ mediaRef, startFrame: cursor, durationFrames: 170 }] });
    cursor += 170;
  }
  const song = await session.importMedia({ source: { path: music } });
  const audioTracks = () => store.timeline.tracks.map((track, index) => ({ track, index })).filter(({ track }) => track.type === "audio");
  await session.addTracks({ type: "audio" });
  const musicTrack = audioTracks().at(-1).index;
  const added = await session.addClips({
    entries: [{ mediaRef: song.mediaRef, trackIndex: musicTrack, startFrame: 0, durationFrames: cursor }]
  });
  await session.setClipProperties({ clipIds: added.addedClipIds, volume: 0.3, fadeOutFrames: 45 });
  const title = await session.addTexts({
    entries: [{
      content: "Three days by the sea",
      startFrame: 0,
      durationFrames: 120,
      fontSize: 44,
      transform: { centerX: 0.5, centerY: 0.5, width: 0.8, height: 0.2 }
    }]
  });

  const server = await startMapleFlowUiServer({ port: 0, mcp: false, session });
  const win = new BrowserWindow({
    show: false,
    width: 1600,
    height: 1180,
    webPreferences: {
      preload: path.join(root, "dist", "src", "desktop", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  const page = (expression) => win.webContents.executeJavaScript(`(async () => { ${expression} })()`, true);
  const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const shoot = async (name) => {
    const image = await win.webContents.capturePage();
    const target = path.join(root, "docs", "images", name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, image.toPNG());
    console.log(`wrote ${path.relative(root, target)}`);
  };

  try {
    await win.loadURL(server.url);
    await settle(1_500);
    await page(`document.getElementById("gate-continue").click();`);
    // Filmstrips and waveforms are rendered in the background after the first paint.
    await settle(12_000);
    await shoot("editor.png");

    const clipId = title.addedClipIds[0];
    const box = await page(`
      const node = document.querySelector('.clip[data-clip-id="${clipId}"]');
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    `);
    if (!box) throw new Error("The title clip is not on the timeline.");
    for (const type of ["mouseDown", "mouseUp"]) {
      win.webContents.sendInputEvent({ type, x: box.x, y: box.y, button: "left", clickCount: 1 });
    }
    await settle(2_500);
    await shoot("inspector.png");
  } finally {
    win.destroy();
    await server.close();
  }
}
