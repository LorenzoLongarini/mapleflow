import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createClip, createMediaManifest, createTimeline, createTrack } from "../src/core/types.js";
import { renderAudioSelectionWav } from "../src/media/ffmpeg/audio.js";
import { renderCompositeTimelineVideo } from "../src/media/ffmpeg/export.js";
import { renderTimelineFrameJpeg } from "../src/media/ffmpeg/previewFrame.js";
import { ffmpegBinary, ffprobeBinary } from "../src/media/binaries.js";

const execFileAsync = promisify(execFile);

test("captions with apostrophes, percent signs and backslashes are drawn as typed", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-captions-"));
  const captionTimeline = (textContent: string) => createTimeline({
    fps: 10,
    width: 320,
    height: 90,
    tracks: [
      createTrack({
        type: "text",
        clips: [
          createClip({
            mediaRef: "text:caption",
            mediaType: "text",
            startFrame: 0,
            durationFrames: 2,
            textContent,
            textStyle: { fontSize: 24, shadow: { enabled: false, color: { r: 0, g: 0, b: 0, a: 1 }, offsetX: 0, offsetY: 0, blur: 0 } }
          })
        ]
      })
    ]
  });
  const litPixels = async (textContent: string, name: string) => {
    const outPath = path.join(root, `${name}.mp4`);
    await renderCompositeTimelineVideo(captionTimeline(textContent), createMediaManifest(), () => undefined, outPath);
    return brightPixelCount(outPath);
  };

  try {
    const plain = await litPixels("dont stop", "plain");
    assert.ok(plain > 100, "the reference caption must be visible");

    // An apostrophe used to end the quoted text= value and fail the whole export.
    const apostrophe = await litPixels("don't stop", "apostrophe");
    assert.ok(apostrophe > plain, "the apostrophe adds ink to the same words");

    // A percent sign started a %{...} expansion, which silently drew nothing.
    assert.ok(await litPixels("50% off", "percent") > 100, "a caption with a percent sign must be visible");
    const expansion = await litPixels("%{n}", "expansion");
    const frameNumber = await litPixels("0", "frame-number");
    assert.ok(expansion > frameNumber * 2, "%{n} is caption text, not a frame counter");

    // A backslash was swallowed as an escape character.
    const withBackslash = await litPixels("a\\b", "backslash");
    const withoutBackslash = await litPixels("ab", "no-backslash");
    assert.ok(withBackslash > withoutBackslash, "the backslash must be drawn");

    // The single-frame preview swallowed the same FFmpeg error and dropped the layer.
    const preview = await renderTimelineFrameJpeg(captionTimeline("it's 100% fine"), createMediaManifest(), () => undefined, 0);
    const previewPath = path.join(root, "preview.jpg");
    await fs.writeFile(previewPath, Buffer.from(preview.base64, "base64"));
    assert.ok(await brightPixelCount(previewPath) > 100, "the preview frame must show the caption");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

/** Pixels of the first frame that are clearly brighter than a black canvas. */
async function brightPixelCount(mediaPath: string): Promise<number> {
  const result = await execFileAsync(ffmpegBinary(), [
    "-v", "error",
    "-i", mediaPath,
    "-frames:v", "1",
    "-f", "rawvideo",
    "-pix_fmt", "gray",
    "-"
  ], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 }) as { stdout: Buffer };
  let count = 0;
  for (const value of result.stdout) {
    if (value > 96) count += 1;
  }
  return count;
}

test("audio mixes with more clips than one FFmpeg command line can carry", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-many-clips-"));
  // A deep media folder, as real footage often has: each clip repeats the path
  // on the command line, so 120 of them need well over 32,767 characters.
  const mediaDir = path.join(root, "footage from the summer trip - camera A - original files", "audio recorded separately on the field recorder - day one");
  const tonePath = path.join(mediaDir, "a continuous tone recorded for the regression test.wav");
  const videoPath = path.join(root, "out.mp4");
  const selectionPath = path.join(root, "selection.wav");
  try {
    await fs.mkdir(mediaDir, { recursive: true });
    await execFileAsync(ffmpegBinary(), ["-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=20", tonePath]);
    // 120 back-to-back cuts of a steady tone: the result must again be a
    // steady tone, with no gap, overlap or level change where groups meet.
    const clips = Array.from({ length: 120 }, (_, index) => createClip({
      id: `cut-${index}`,
      mediaRef: "tone",
      mediaType: "audio",
      startFrame: index * 3,
      durationFrames: 3,
      trimStartFrame: index * 4
    }));
    const timeline = createTimeline({ fps: 30, width: 160, height: 90, tracks: [createTrack({ type: "audio", clips })] });
    const manifest = createMediaManifest({
      entries: [{ id: "tone", name: "Tone", type: "audio", source: { external: { absolutePath: tonePath } }, duration: 20 }]
    });

    await renderCompositeTimelineVideo(timeline, manifest, () => tonePath, videoPath);
    const exported = await windowedRms(videoPath, 0.5);
    assert.ok(exported.length >= 23, "the mix covers the whole 12 second timeline");
    const reference = exported[0];
    assert.ok(reference > 0.05, "the tone must be audible");
    for (const [index, level] of exported.entries()) {
      assert.ok(Math.abs(level - reference) < reference * 0.15, `export level drifts in window ${index}: ${level} vs ${reference}`);
    }

    // Transcription and audio cleanup render a selection through the same mixer.
    const selectedIds = clips.slice(0, 40).map((clip) => clip.id);
    const selection = await renderAudioSelectionWav(timeline, manifest, () => tonePath, selectedIds, selectionPath);
    assert.equal(selection.clipIds.length, 40);
    assert.equal(selection.durationSeconds, 4);
    const selected = await windowedRms(selectionPath, 0.5);
    assert.equal(selected.length, 8);
    for (const [index, level] of selected.entries()) {
      assert.ok(Math.abs(level - selected[0]) < selected[0] * 0.15, `selection level drifts in window ${index}: ${level} vs ${selected[0]}`);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

/** RMS level of consecutive windows of the file's audio, as mono 8 kHz samples. */
async function windowedRms(mediaPath: string, windowSeconds: number): Promise<number[]> {
  const sampleRate = 8000;
  const result = await execFileAsync(ffmpegBinary(), [
    "-v", "error", "-i", mediaPath, "-vn", "-f", "s16le", "-ac", "1", "-ar", String(sampleRate), "-"
  ], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }) as { stdout: Buffer };
  const windowSamples = Math.round(windowSeconds * sampleRate);
  const totalSamples = Math.floor(result.stdout.length / 2);
  const levels: number[] = [];
  for (let start = 0; start + windowSamples <= totalSamples; start += windowSamples) {
    let sumSquares = 0;
    for (let index = start; index < start + windowSamples; index += 1) {
      const sample = result.stdout.readInt16LE(index * 2) / 32768;
      sumSquares += sample * sample;
    }
    levels.push(Math.sqrt(sumSquares / windowSamples));
  }
  return levels;
}

function silentTimeline() {
  return createTimeline({
    fps: 10,
    width: 160,
    height: 90,
    tracks: [
      createTrack({
        type: "text",
        clips: [createClip({ mediaRef: "text:title", mediaType: "text", startFrame: 0, durationFrames: 3, textContent: "Title" })]
      })
    ]
  });
}

test("a video without audio exports to a different drive than the temp folder", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-cross-device-"));
  const outPath = path.join(root, "out.mp4");
  try {
    // What Windows answers when the temp folder is on C: and the export goes to D:.
    const rename = fs.rename.bind(fs);
    t.mock.method(fs, "rename", async (from: string, to: string) => {
      if (to === outPath) {
        throw Object.assign(new Error("EXDEV: cross-device link not permitted, rename"), { code: "EXDEV" });
      }
      return rename(from, to);
    });

    const result = await renderCompositeTimelineVideo(silentTimeline(), createMediaManifest(), () => undefined, outPath);

    assert.equal(result.outputPath, outPath);
    assert.ok((await fs.stat(outPath)).size > 0);
  } finally {
    t.mock.restoreAll();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("an export that finished is not failed by a temp folder that cannot be removed yet", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-temp-cleanup-"));
  const outPath = path.join(root, "out.mp4");
  const rm = fs.rm.bind(fs);
  const held: string[] = [];
  try {
    // An antivirus scan still holding one of the rendered segments.
    t.mock.method(fs, "rm", async (target: string, options?: Parameters<typeof fs.rm>[1]) => {
      if (path.basename(target).startsWith("mapleflow-render-")) {
        held.push(target);
        throw Object.assign(new Error("EBUSY: resource busy or locked, rmdir"), { code: "EBUSY" });
      }
      return rm(target, options);
    });

    const result = await renderCompositeTimelineVideo(silentTimeline(), createMediaManifest(), () => undefined, outPath);

    assert.equal(result.outputPath, outPath);
    assert.ok((await fs.stat(outPath)).size > 0);
  } finally {
    t.mock.restoreAll();
    await Promise.all(held.map((target) => rm(target, { recursive: true, force: true })));
    await rm(root, { recursive: true, force: true });
  }
});

test("an export with sound keeps every frame of the timeline, the last ones included", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-tail-"));
  const source = path.join(root, "source.mp4");
  // Phone-like footage: 29.97 fps picture with sound, on a 30 fps timeline.
  await execFileAsync(ffmpegBinary(), [
    "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30000/1001:d=6", "-f", "lavfi", "-i", "sine=f=440:d=6",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", source
  ]);
  const manifest = createMediaManifest();
  manifest.entries.push({
    id: "m1", name: "source.mp4", type: "video", source: { external: { absolutePath: source } },
    duration: 6, hasAudio: true, sourceWidth: 160, sourceHeight: 90, sourceFPS: 29.97
  });
  // Three takes butted together, as a cut of talking footage leaves them.
  const takes = [[10, 47], [70, 31], [120, 23]];
  const clipsOf = (mediaType: "video" | "audio") => {
    let startFrame = 0;
    return takes.map(([trimStartFrame, durationFrames]) => {
      const clip = createClip({ mediaRef: "m1", mediaType, startFrame, durationFrames, trimStartFrame });
      startFrame += durationFrames;
      return clip;
    });
  };
  const timeline = createTimeline({
    fps: 30,
    width: 160,
    height: 90,
    tracks: [createTrack({ type: "video", clips: clipsOf("video") }), createTrack({ type: "audio", clips: clipsOf("audio") })]
  });

  try {
    const outPath = path.join(root, "out.mp4");
    await renderCompositeTimelineVideo(timeline, manifest, () => source, outPath);
    const { stdout } = await execFileAsync(ffprobeBinary(), [
      "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", outPath
    ]);
    assert.equal(Number(stdout.trim()), 101, "47 + 31 + 23 frames, none lost at the end");
    const sound = await execFileAsync(ffprobeBinary(), [
      "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0", outPath
    ]);
    assert.ok(Math.abs(Number(sound.stdout.trim()) - 101 / 30) < 0.03, "the sound is as long as the picture");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a preview frame shows footage whose first frame after a seek arrives late", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-preview-late-"));
  const source = path.join(root, "sparse.mp4");
  // One frame a second: seeking between two frames hands over the next one with
  // a timestamp well past zero, as phone footage with an edit list does.
  await execFileAsync(ffmpegBinary(), [
    "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=1:d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", source
  ]);
  const manifest = createMediaManifest();
  manifest.entries.push({
    id: "m1", name: "sparse.mp4", type: "video", source: { external: { absolutePath: source } },
    duration: 4, sourceWidth: 160, sourceHeight: 90, sourceFPS: 1
  });
  const timeline = createTimeline({
    fps: 30,
    width: 160,
    height: 90,
    tracks: [
      createTrack({
        type: "video",
        clips: [createClip({ mediaRef: "m1", mediaType: "video", startFrame: 0, durationFrames: 60, trimStartFrame: 15 })]
      })
    ]
  });

  try {
    const preview = await renderTimelineFrameJpeg(timeline, manifest, () => source, 0);
    const previewPath = path.join(root, "preview.jpg");
    await fs.writeFile(previewPath, Buffer.from(preview.base64, "base64"));
    assert.ok(await brightPixelCount(previewPath) > 1000, "the frame must show the picture, not the empty canvas");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
