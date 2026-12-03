import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import sharp from "sharp";
import { EditorSession } from "../src/app/editorSession.js";
import { ProjectStore } from "../src/app/projectStore.js";
import { createClip, createMediaManifest, createTimeline, createTrack, type Timeline } from "../src/core/types.js";
import { ffmpegBinary } from "../src/media/binaries.js";
import { extractAudioWav } from "../src/media/ffmpeg/audio.js";
import { renderCompositeTimelineVideo } from "../src/media/ffmpeg/export.js";
import { renderTimelineFrameJpeg } from "../src/media/ffmpeg/previewFrame.js";
import { runFfmpeg } from "../src/media/ffmpeg/run.js";

const execFileAsync = promisify(execFile);

async function tempDir(name: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `mapleflow-rendering-${name}-`));
}

/** The first frame of a video or image as grey levels, one byte per pixel. */
async function greyFrame(mediaPath: string, width: number, height: number): Promise<(x: number, y: number) => number> {
  const result = await execFileAsync(ffmpegBinary(), [
    "-v", "error", "-i", mediaPath, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"
  ], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }) as { stdout: Buffer };
  assert.equal(result.stdout.length, width * height, "unexpected frame size");
  return (x, y) => result.stdout[y * width + x];
}

async function previewFrame(timeline: Timeline, manifest: ReturnType<typeof createMediaManifest>, resolve: () => string | undefined, directory: string) {
  const image = await renderTimelineFrameJpeg(timeline, manifest, resolve, 0);
  const imagePath = path.join(directory, `preview-${crypto.randomUUID().slice(0, 8)}.jpg`);
  await fs.writeFile(imagePath, Buffer.from(image.base64, "base64"));
  return { image, pixel: await greyFrame(imagePath, timeline.width, timeline.height) };
}

test("a rotated clip turns about the centre of its box, in the preview frame and in the export alike", async () => {
  const root = await tempDir("rotation");
  try {
    // A white bar, 100 x 20 on a 200 x 200 canvas, turned upright.
    const barPath = path.join(root, "bar.png");
    await sharp({ create: { width: 100, height: 20, channels: 3, background: { r: 255, g: 255, b: 255 } } }).png().toFile(barPath);
    const timeline = createTimeline({
      fps: 10,
      width: 200,
      height: 200,
      tracks: [
        createTrack({
          type: "video",
          clips: [
            createClip({
              mediaRef: "bar",
              mediaType: "image",
              startFrame: 0,
              durationFrames: 2,
              transform: { centerX: 0.5, centerY: 0.5, width: 0.5, height: 0.1, rotation: 90 }
            })
          ]
        })
      ]
    });
    const manifest = createMediaManifest({
      entries: [{ id: "bar", name: "Bar", type: "image", source: { external: { absolutePath: barPath } }, duration: 5 }]
    });

    const upright = (pixel: (x: number, y: number) => number, label: string) => {
      // Full length along the vertical axis...
      assert.ok(pixel(100, 60) > 200 && pixel(100, 140) > 200, `${label}: the bar must reach 40 px above and below the centre`);
      // ...and no longer lying across the horizontal one.
      assert.ok(pixel(60, 100) < 40 && pixel(140, 100) < 40, `${label}: nothing may remain where the bar lay before`);
    };

    const preview = await previewFrame(timeline, manifest, () => barPath, root);
    assert.equal(preview.image.warnings, undefined);
    upright(preview.pixel, "preview");

    // The export used to rotate the source and then shrink it back into the box.
    const videoPath = path.join(root, "rotated.mp4");
    await renderCompositeTimelineVideo(timeline, manifest, () => barPath, videoPath);
    upright(await greyFrame(videoPath, 200, 200), "export");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("text is drawn where its clip is placed in the preview frame, as it is in the export", async () => {
  const root = await tempDir("text-placement");
  try {
    const timeline = createTimeline({
      fps: 10,
      width: 320,
      height: 200,
      tracks: [
        createTrack({
          type: "text",
          clips: [
            createClip({
              mediaRef: "text:lower",
              mediaType: "text",
              startFrame: 0,
              durationFrames: 2,
              textContent: "LOWER",
              textStyle: { fontSize: 28, shadow: { enabled: false, color: { r: 0, g: 0, b: 0, a: 1 }, offsetX: 0, offsetY: 0, blur: 0 } },
              transform: { centerX: 0.5, centerY: 0.8, width: 0.8, height: 0.2 }
            })
          ]
        })
      ]
    });
    const inkCentreY = (pixel: (x: number, y: number) => number) => {
      let rows = 0;
      let lit = 0;
      for (let y = 0; y < 200; y += 1) {
        for (let x = 0; x < 320; x += 1) {
          if (pixel(x, y) > 128) {
            rows += y;
            lit += 1;
          }
        }
      }
      assert.ok(lit > 50, "the text must be visible");
      return rows / lit;
    };

    const preview = await previewFrame(timeline, createMediaManifest(), () => undefined, root);
    const videoPath = path.join(root, "text.mp4");
    await renderCompositeTimelineVideo(timeline, createMediaManifest(), () => undefined, videoPath);
    const previewY = inkCentreY(preview.pixel);
    const exportY = inkCentreY(await greyFrame(videoPath, 320, 200));

    // The clip sits at 80% of the height; the preview frame used to ignore that and centre it.
    assert.ok(Math.abs(previewY - 160) < 8, `preview text centre at y=${previewY}`);
    assert.ok(Math.abs(previewY - exportY) < 4, `preview ${previewY} and export ${exportY} disagree`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a layer that cannot be drawn is reported instead of silently missing from the frame", async () => {
  const root = await tempDir("broken-layer");
  try {
    const brokenPath = path.join(root, "broken.png");
    await fs.writeFile(brokenPath, "this is not an image");
    const timeline = createTimeline({
      fps: 10,
      width: 160,
      height: 90,
      tracks: [createTrack({ type: "video", clips: [createClip({ id: "broken-clip", mediaRef: "broken", mediaType: "image", startFrame: 0, durationFrames: 2 })] })]
    });
    const manifest = createMediaManifest({
      entries: [{ id: "broken", name: "Broken", type: "image", source: { external: { absolutePath: brokenPath } }, duration: 5 }]
    });
    const image = await renderTimelineFrameJpeg(timeline, manifest, () => brokenPath, 0);
    assert.ok(image.base64.length > 0, "the rest of the frame is still rendered");
    assert.equal(image.warnings?.length, 1);
    assert.match(image.warnings![0], /broken-clip/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

/** Seconds at which the file's audio first rises above a clear level. */
async function soundOnsetSeconds(mediaPath: string): Promise<number> {
  const sampleRate = 48_000;
  const result = await execFileAsync(ffmpegBinary(), [
    "-v", "error", "-i", mediaPath, "-vn", "-ac", "1", "-ar", String(sampleRate), "-f", "s16le", "-"
  ], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }) as { stdout: Buffer };
  for (let offset = 0; offset + 1 < result.stdout.length; offset += 2) {
    if (Math.abs(result.stdout.readInt16LE(offset)) > 6_000) return offset / 2 / sampleRate;
  }
  return Number.NaN;
}

test("exported audio starts when it does on the timeline, not a few hundredths of a second late", async () => {
  const root = await tempDir("audio-sync");
  try {
    // One second of silence, then a tone: the tone must start at 1.000 s.
    const tonePath = path.join(root, "late-tone.wav");
    await execFileAsync(ffmpegBinary(), [
      "-y", "-v", "error", "-f", "lavfi", "-i", "aevalsrc='if(gte(t,1),0.6*sin(2*PI*1000*t),0)':d=2:s=48000", tonePath
    ]);
    assert.ok(Math.abs(await soundOnsetSeconds(tonePath) - 1) < 0.002, "the fixture itself starts at one second");

    const timeline = createTimeline({
      fps: 30,
      width: 160,
      height: 90,
      tracks: [createTrack({ type: "audio", clips: [createClip({ mediaRef: "tone", mediaType: "audio", startFrame: 0, durationFrames: 60 })] })]
    });
    const manifest = createMediaManifest({
      entries: [{ id: "tone", name: "Tone", type: "audio", source: { external: { absolutePath: tonePath } }, duration: 2 }]
    });
    const videoPath = path.join(root, "sync.mp4");
    await renderCompositeTimelineVideo(timeline, manifest, () => tonePath, videoPath);

    // Two errors used to hide each other here: a tempo filter applied even at
    // normal speed ate 23 ms from the start of every clip, and the raw ADTS
    // intermediate added about as much back. Either one alone is audible as
    // lip-sync drift; neither may be present.
    const onset = await soundOnsetSeconds(videoPath);
    assert.ok(Math.abs(onset - 1) < 0.008, `the tone starts at ${onset} s in the export`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("an audio clip whose file has no audio stream does not fail the export", async () => {
  const root = await tempDir("silent-source");
  try {
    // What a linked audio clip points at after its video is relinked to a take without sound.
    const silentPath = path.join(root, "no-sound.mp4");
    await execFileAsync(ffmpegBinary(), [
      "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=10:d=1", "-pix_fmt", "yuv420p", silentPath
    ]);
    const timeline = createTimeline({
      fps: 10,
      width: 160,
      height: 90,
      tracks: [
        createTrack({ type: "video", clips: [createClip({ mediaRef: "take", mediaType: "video", startFrame: 0, durationFrames: 10, linkGroupId: "pair" })] }),
        createTrack({ type: "audio", clips: [createClip({ mediaRef: "take", mediaType: "audio", startFrame: 0, durationFrames: 10, linkGroupId: "pair" })] })
      ]
    });
    const manifest = createMediaManifest({
      entries: [{ id: "take", name: "Take", type: "video", source: { external: { absolutePath: silentPath } }, duration: 1, hasAudio: true }]
    });
    const videoPath = path.join(root, "out.mp4");
    const result = await renderCompositeTimelineVideo(timeline, manifest, () => silentPath, videoPath);
    assert.equal(result.durationSeconds, 1);
    assert.ok((await fs.stat(videoPath)).size > 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a failed export leaves no half-written video and keeps the one that was there", async () => {
  const root = await tempDir("failed-export");
  try {
    const store = await ProjectStore.open(path.join(root, "Failing.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    const brokenPath = path.join(root, "broken.png");
    await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 0, b: 0 } } }).png().toFile(brokenPath);
    const imported = await session.importMedia({ source: { path: brokenPath } });
    await session.addClips({ entries: [{ mediaRef: imported.mediaRef, startFrame: 0, durationFrames: 10 }] });
    // The file goes bad after import, as when a drive is unplugged mid-project.
    await fs.writeFile(brokenPath, "no longer an image");

    const outputPath = path.join(root, "final.mp4");
    await fs.writeFile(outputPath, "the previous export");
    await assert.rejects(session.exportProject({ outputPath }), /cannot be read/);

    assert.equal(await fs.readFile(outputPath, "utf8"), "the previous export");
    const leftovers = (await fs.readdir(root)).filter((name) => name.includes(".partial"));
    assert.deepEqual(leftovers, []);
    assert.deepEqual(session.getExportProgress(), { active: false });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("FFmpeg that runs out of time says so", async () => {
  // -re paces the synthetic source in real time, so this would take 30 s.
  await assert.rejects(
    runFfmpeg(["-re", "-f", "lavfi", "-i", "testsrc=d=30:r=10", "-f", "null", "-"], { timeoutMs: 400 }),
    /timed out after/
  );
});

test("audio extracted for one clip covers that clip's part of the source at its speed", async () => {
  const root = await tempDir("clip-audio");
  try {
    const sourcePath = path.join(root, "source.wav");
    // Silent until 3 s, then a tone: a window starting at 2 s must hear it one second in.
    await execFileAsync(ffmpegBinary(), [
      "-y", "-v", "error", "-f", "lavfi", "-i", "aevalsrc='if(gte(t,3),0.6*sin(2*PI*1000*t),0)':d=6:s=48000", sourcePath
    ]);
    const windowPath = path.join(root, "window.wav");
    await extractAudioWav(sourcePath, windowPath, { startSeconds: 2, durationSeconds: 2 });
    assert.ok(Math.abs(await soundOnsetSeconds(windowPath) - 1) < 0.01);

    // At double speed the same two source seconds last one, and the tone arrives at 0.5 s.
    const fastPath = path.join(root, "fast.wav");
    await extractAudioWav(sourcePath, fastPath, { startSeconds: 2, durationSeconds: 2, speed: 2 });
    assert.ok(Math.abs(await soundOnsetSeconds(fastPath) - 0.5) < 0.03);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("text is drawn in the font its style names", { skip: process.platform !== "win32" }, async () => {
  const root = await tempDir("fonts");
  try {
    const ink = async (fontName: string) => {
      const timeline = createTimeline({
        fps: 10,
        width: 480,
        height: 120,
        tracks: [
          createTrack({
            type: "text",
            clips: [
              createClip({
                mediaRef: "text:font",
                mediaType: "text",
                startFrame: 0,
                durationFrames: 2,
                textContent: "Hamburg",
                textStyle: { fontName, fontSize: 60, shadow: { enabled: false, color: { r: 0, g: 0, b: 0, a: 1 }, offsetX: 0, offsetY: 0, blur: 0 } }
              })
            ]
          })
        ]
      });
      const { pixel } = await previewFrame(timeline, createMediaManifest(), () => undefined, root);
      let lit = 0;
      for (let y = 0; y < 120; y += 1) {
        for (let x = 0; x < 480; x += 1) {
          if (pixel(x, y) > 128) lit += 1;
        }
      }
      return lit;
    };

    const arial = await ink("Arial");
    const black = await ink("Arial Black");
    const bold = await ink("Arial Bold");
    assert.ok(arial > 500, "the text must be visible");
    // Every style used to be drawn in regular Arial whatever it asked for.
    assert.ok(black > arial * 1.3, `Arial Black (${black}) must be heavier than Arial (${arial})`);
    assert.ok(bold > arial * 1.1 && bold < black, `Arial Bold (${bold}) sits between Arial (${arial}) and Arial Black (${black})`);
    // Older projects name a font Windows does not have; it stays the Arial it always was.
    assert.equal(await ink("Helvetica-Bold"), arial);
    // A font that is not installed falls back to the one the editor preview shows.
    assert.equal(await ink("No Such Font Anywhere"), await ink("Segoe UI"));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
