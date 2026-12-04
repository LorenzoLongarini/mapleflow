import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import sharp from "sharp";
import { createClip, createMediaManifest, createTimeline, createTrack } from "../src/core/types.js";
import { ffmpegBinary, ffprobeBinary, normalizePackagedBinaryPath } from "../src/media/binaries.js";
import { resolveSelectedAudioClipIds } from "../src/core/tracks.js";
import { getDeepFilterNet3Status, deepFilterNet3CommandArgs, runDeepFilterNet3 } from "../src/media/deepFilterNet.js";
import { alignAudioWavDuration, renderAudioSelectionWav } from "../src/media/ffmpeg/audio.js";
import { renderCompositeTimelineVideo } from "../src/media/ffmpeg/export.js";
import { renderTimelineFrameJpeg } from "../src/media/ffmpeg/previewFrame.js";
import { renderWaveformPng } from "../src/media/ffmpeg/thumbnails.js";
import { metadataFromFfprobe } from "../src/media/ffprobe.js";

const execFileAsync = promisify(execFile);

test("ffprobe metadata maps video duration, dimensions, fps, and audio presence", () => {
  const metadata = metadataFromFfprobe(
    {
      streams: [
        {
          codec_type: "video",
          codec_name: "vp9",
          pix_fmt: "yuv420p",
          width: 1920,
          height: 1080,
          avg_frame_rate: "30000/1001",
          tags: { alpha_mode: "1" }
        },
        { codec_type: "audio" }
      ],
      format: { duration: "12.5" }
    },
    "video"
  );

  assert.equal(metadata.duration, 12.5);
  assert.equal(metadata.sourceWidth, 1920);
  assert.equal(metadata.sourceHeight, 1080);
  assert.equal(Math.round((metadata.sourceFPS ?? 0) * 1000), 29970);
  assert.equal(metadata.hasAudio, true);
  assert.equal(metadata.videoCodec, "vp9");
  assert.equal(metadata.hasAlpha, true);
});

test("packaged binary paths resolve from app.asar.unpacked", () => {
  assert.equal(
    normalizePackagedBinaryPath("C:\\App\\resources\\app.asar\\node_modules\\ffmpeg-static\\ffmpeg.exe"),
    "C:\\App\\resources\\app.asar.unpacked\\node_modules\\ffmpeg-static\\ffmpeg.exe"
  );
});

test("DeepFilterNet3 expands selected link and edit groups to their audio clips", () => {
  const timeline = createTimeline({
    tracks: [
      createTrack({
        type: "video",
        clips: [
          createClip({ id: "visual-linked", mediaRef: "video", mediaType: "video", linkGroupId: "link-1", startFrame: 0, durationFrames: 30 }),
          createClip({ id: "visual-grouped", mediaRef: "image", mediaType: "image", editGroupId: "edit-1", startFrame: 30, durationFrames: 30 })
        ]
      }),
      createTrack({
        type: "audio",
        clips: [
          createClip({ id: "audio-linked", mediaRef: "video-audio", mediaType: "audio", linkGroupId: "link-1", startFrame: 0, durationFrames: 30 }),
          createClip({ id: "audio-grouped", mediaRef: "voice", mediaType: "audio", editGroupId: "edit-1", startFrame: 30, durationFrames: 30 }),
          createClip({ id: "audio-unrelated", mediaRef: "music", mediaType: "audio", startFrame: 60, durationFrames: 30 })
        ]
      })
    ]
  });

  assert.deepEqual(resolveSelectedAudioClipIds(timeline, ["visual-linked"]), ["audio-linked"]);
  assert.deepEqual(resolveSelectedAudioClipIds(timeline, ["visual-grouped"]), ["audio-grouped"]);
  assert.deepEqual(resolveSelectedAudioClipIds(timeline, ["audio-unrelated"]), ["audio-unrelated"]);
  assert.deepEqual(
    deepFilterNet3CommandArgs("C:/input.wav", "C:/out", "C:/model", { postFilter: true }),
    ["-m", "C:/model", "-o", "C:/out", "-D", "--pf", "C:/input.wav"]
  );
  assert.deepEqual(
    deepFilterNet3CommandArgs("C:/input.wav", "C:/out", undefined),
    ["-o", "C:/out", "-D", "C:/input.wav"]
  );
});

test("bundled DeepFilterNet3 runtime verifies and cleans a 48 kHz WAV", async (t) => {
  if (process.platform !== "win32") {
    t.skip("The bundled DeepFilterNet runtime is a Windows x64 executable.");
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-deepfilter-runtime-"));
  const inputPath = path.join(root, "input.wav");
  const cleanedPath = path.join(root, "cleaned.wav");
  const alignedPath = path.join(root, "aligned.wav");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
      "-f", "lavfi", "-i", "anoisesrc=color=white:sample_rate=48000:duration=1:amplitude=0.1",
      "-filter_complex", "[0:a][1:a]amix=inputs=2:normalize=0",
      "-ac", "1", "-ar", "48000", inputPath
    ]);
    const status = await getDeepFilterNet3Status({ verifyRuntime: true });
    assert.equal(status.ready, true);
    assert.equal(status.verified, true);
    assert.equal(status.model.embedded, true);

    const result = await runDeepFilterNet3(inputPath, cleanedPath);
    assert.equal(result.modelSource, "embedded");
    await alignAudioWavDuration(cleanedPath, alignedPath, 1, { sampleRate: 48_000, channels: 1 });
    const metadata = await execFileAsync(ffprobeBinary(), [
      "-v", "error",
      "-show_entries", "format=duration:stream=sample_rate,channels",
      "-of", "default=noprint_wrappers=1",
      alignedPath
    ]);
    assert.match(metadata.stdout, /sample_rate=48000/);
    assert.match(metadata.stdout, /channels=1/);
    const duration = Number(metadata.stdout.match(/duration=([0-9.]+)/)?.[1]);
    assert.ok(duration >= 0.999 && duration <= 1.001);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("waveform rendering produces a zoom-safe vector for timeline audio", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-waveform-"));
  const audioPath = path.join(root, "tone.wav");
  try {
    await execFileAsync(ffmpegBinary(), ["-y", "-f", "lavfi", "-i", "sine=frequency=660:duration=0.5", audioPath]);
    const waveform = await renderWaveformPng(audioPath, { width: 320, height: 80 });
    const svg = Buffer.from(waveform.base64, "base64");
    assert.equal(waveform.mediaType, "image/svg+xml");
    assert.equal(waveform.width, 320);
    assert.equal(waveform.height, 80);
    const markup = svg.toString("utf8");
    assert.match(markup, /^<svg[^>]+viewBox="0 0 320 80"/);
    assert.match(markup, /vector-effect="non-scaling-stroke"/);
    assert.match(markup, /<path d="M0,/);
    const rendered = await sharp(svg).png().toBuffer();
    const info = await sharp(rendered).metadata();
    assert.equal(info.width, 320);
    assert.equal(info.height, 80);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("video export renders sequential visual clips without black fallback segments", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-sequential-"));
  const redPath = path.join(root, "red.mp4");
  const greenPath = path.join(root, "green.mp4");
  const outPath = path.join(root, "out.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y", "-f", "lavfi", "-i", "color=c=red:s=96x54:r=30:d=2",
      "-pix_fmt", "yuv420p", redPath
    ]);
    await execFileAsync(ffmpegBinary(), [
      "-y", "-f", "lavfi", "-i", "color=c=green:s=96x54:r=30:d=2",
      "-pix_fmt", "yuv420p", greenPath
    ]);

    const timeline = createTimeline({
      fps: 30,
      width: 96,
      height: 54,
      tracks: [
        createTrack({
          type: "video",
          clips: [
            createClip({ mediaRef: "red", mediaType: "video", startFrame: 0, durationFrames: 60 }),
            createClip({ mediaRef: "green", mediaType: "video", startFrame: 60, durationFrames: 60 })
          ]
        })
      ]
    });
    const manifest = createMediaManifest({
      entries: [
        { id: "red", name: "Red", type: "video", source: { external: { absolutePath: redPath } }, duration: 2 },
        { id: "green", name: "Green", type: "video", source: { external: { absolutePath: greenPath } }, duration: 2 }
      ]
    });

    await renderCompositeTimelineVideo(timeline, manifest, (entry) =>
      "external" in entry.source ? entry.source.external.absolutePath : undefined,
      outPath
    );

    const { stderr } = await execFileAsync(ffmpegBinary(), [
      "-hide_banner",
      "-i", outPath,
      "-vf", "blackdetect=d=0.1:pic_th=0.98",
      "-an",
      "-f", "null",
      "-"
    ]);
    assert.equal(stderr.includes("black_start"), false, stderr);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("video export rebases fractional-rate source timestamps at cut boundaries", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-cut-pts-"));
  const sourcePath = path.join(root, "source.mp4");
  const outPath = path.join(root, "out.mp4");
  try {
    // Phone footage commonly uses 29.97 fps while the project timeline uses 30.
    // Seeking such a source can make its first decoded frame start after PTS 0.
    await execFileAsync(ffmpegBinary(), [
      "-y", "-f", "lavfi", "-i", "color=c=red:s=96x54:r=30000/1001:d=35",
      "-pix_fmt", "yuv420p", sourcePath
    ]);

    const timeline = createTimeline({
      fps: 30,
      width: 96,
      height: 54,
      tracks: [createTrack({
        type: "video",
        clips: [
          createClip({
            mediaRef: "source",
            mediaType: "video",
            startFrame: 0,
            durationFrames: 755,
            trimStartFrame: 20
          }),
          createClip({
            mediaRef: "source",
            mediaType: "video",
            startFrame: 755,
            durationFrames: 170,
            trimStartFrame: 840
          })
        ]
      })]
    });
    const manifest = createMediaManifest({
      entries: [{
        id: "source",
        name: "Fractional-rate source",
        type: "video",
        source: { external: { absolutePath: sourcePath } },
        duration: 35,
        sourceFPS: 30000 / 1001
      }]
    });

    await renderCompositeTimelineVideo(timeline, manifest, (entry) =>
      "external" in entry.source ? entry.source.external.absolutePath : undefined,
      outPath
    );

    const { stderr } = await execFileAsync(ffmpegBinary(), [
      "-hide_banner", "-i", outPath,
      "-vf", "blackdetect=d=0.001:pix_th=0.10",
      "-an", "-f", "null", "-"
    ]);
    assert.equal(stderr.includes("black_start"), false, stderr);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("video export writes a VP9 WebM when the requested extension is .webm", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-webm-"));
  const sourcePath = path.join(root, "source.mp4");
  const outPath = path.join(root, "out.webm");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x36:r=30:d=1",
      "-pix_fmt", "yuv420p", sourcePath
    ]);
    const timeline = createTimeline({
      fps: 30,
      width: 64,
      height: 36,
      tracks: [createTrack({ type: "video", clips: [
        createClip({ mediaRef: "blue", mediaType: "video", startFrame: 0, durationFrames: 30 })
      ] })]
    });
    const manifest = createMediaManifest({
      entries: [{ id: "blue", name: "Blue", type: "video", source: { external: { absolutePath: sourcePath } }, duration: 1 }]
    });

    await renderCompositeTimelineVideo(timeline, manifest, (entry) =>
      "external" in entry.source ? entry.source.external.absolutePath : undefined,
      outPath
    );

    const { stdout } = await execFileAsync(ffprobeBinary(), [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "default=nw=1:nk=1", outPath
    ]);
    assert.equal(stdout.trim(), "vp9");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("video export handles non-integer timeline durations with audio", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-noninteger-audio-"));
  const firstPath = path.join(root, "first.mp4");
  const secondPath = path.join(root, "second.mp4");
  const outPath = path.join(root, "out.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "testsrc=size=96x54:rate=30:duration=6",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-shortest",
      firstPath
    ]);
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "testsrc2=size=96x54:rate=30:duration=4.6",
      "-f", "lavfi", "-i", "sine=frequency=660:duration=4.6",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-shortest",
      secondPath
    ]);

    const timeline = createTimeline({
      fps: 30,
      width: 96,
      height: 54,
      tracks: [
        createTrack({
          type: "video",
          clips: [
            createClip({ mediaRef: "first", mediaType: "video", startFrame: 0, durationFrames: 177 }),
            createClip({ mediaRef: "second", mediaType: "video", startFrame: 177, durationFrames: 136 })
          ]
        }),
        createTrack({
          type: "audio",
          clips: [
            createClip({ mediaRef: "first", mediaType: "audio", sourceClipType: "video", startFrame: 0, durationFrames: 177 }),
            createClip({ mediaRef: "second", mediaType: "audio", sourceClipType: "video", startFrame: 177, durationFrames: 136 })
          ]
        })
      ]
    });
    const manifest = createMediaManifest({
      entries: [
        { id: "first", name: "First", type: "video", source: { external: { absolutePath: firstPath } }, duration: 6, hasAudio: true },
        { id: "second", name: "Second", type: "video", source: { external: { absolutePath: secondPath } }, duration: 4.6, hasAudio: true }
      ]
    });

    const exported = await renderCompositeTimelineVideo(timeline, manifest, (entry) =>
      "external" in entry.source ? entry.source.external.absolutePath : undefined,
      outPath
    );

    assert.equal(exported.durationSeconds, 313 / 30);
    const { stdout } = await execFileAsync(ffprobeBinary(), [
      "-v", "error",
      "-show_entries", "stream=codec_type",
      "-of", "csv=p=0",
      outPath
    ]);
    assert.deepEqual(stdout.trim().split(/\r?\n/).sort(), ["audio", "video"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("video export fits chroma-subsampled WebP into an odd-width visual box", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-odd-box-"));
  const webpPath = path.join(root, "wide.webp");
  const outPath = path.join(root, "out.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "color=c=white:s=861x114:d=1",
      "-frames:v", "1",
      "-c:v", "libwebp",
      "-pix_fmt", "yuva420p",
      webpPath
    ]);

    const timeline = createTimeline({
      fps: 30,
      width: 1920,
      height: 1080,
      tracks: [
        createTrack({
          type: "video",
          clips: [
            createClip({
              mediaRef: "wide-webp",
              mediaType: "image",
              startFrame: 0,
              durationFrames: 1,
              transform: { width: 0.289, height: 0.289 }
            })
          ]
        })
      ]
    });
    const manifest = createMediaManifest({
      entries: [{
        id: "wide-webp",
        name: "Wide WebP",
        type: "image",
        source: { external: { absolutePath: webpPath } },
        duration: 1,
        sourceWidth: 861,
        sourceHeight: 114
      }]
    });

    const exported = await renderCompositeTimelineVideo(timeline, manifest, (entry) =>
      "external" in entry.source ? entry.source.external.absolutePath : undefined,
      outPath
    );

    assert.equal(exported.durationSeconds, 1 / 30);
    assert.equal(await fs.stat(outPath).then(() => true, () => false), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("video export preserves VP9 WebM alpha over lower visual layers", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-vp9-alpha-"));
  const overlayPath = path.join(root, "overlay.webm");
  const outPath = path.join(root, "out.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi",
      "-i", "nullsrc=s=96x54:r=30:d=1,format=rgba,geq=r=0:g=0:b=255:a='255*lt(X,24)'",
      "-c:v", "libvpx-vp9",
      "-pix_fmt", "yuva420p",
      overlayPath
    ]);

    const timeline = createTimeline({
      fps: 30,
      width: 96,
      height: 54,
      backgroundColor: "#ff0000",
      tracks: [
        createTrack({
          type: "video",
          clips: [
            createClip({
              mediaRef: "alpha-overlay",
              mediaType: "video",
              startFrame: 0,
              durationFrames: 30
            })
          ]
        })
      ]
    });
    const manifest = createMediaManifest({
      entries: [{
        id: "alpha-overlay",
        name: "Alpha overlay",
        type: "video",
        source: { external: { absolutePath: overlayPath } },
        duration: 1,
        sourceWidth: 96,
        sourceHeight: 54,
        sourceFPS: 30
      }]
    });

    await renderCompositeTimelineVideo(timeline, manifest, (entry) =>
      "external" in entry.source ? entry.source.external.absolutePath : undefined,
      outPath
    );

    const opaqueBlue = await framePixelRgb(outPath, 10, 26);
    const transparentRed = await framePixelRgb(outPath, 80, 26);
    assert.equal(opaqueBlue[2] > 180 && opaqueBlue[0] < 70, true, `opaque pixel: ${opaqueBlue}`);
    assert.equal(
      transparentRed[0] > 180 && transparentRed[1] < 70 && transparentRed[2] < 70,
      true,
      `transparent pixel: ${transparentRed}`
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("preview frame rendering applies visual blur effects", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-preview-effects-"));
  const imagePath = path.join(root, "pattern.png");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "testsrc=size=96x54:rate=1:duration=1",
      "-frames:v", "1",
      imagePath
    ]);

    const manifest = createMediaManifest({
      entries: [{ id: "pattern", name: "Pattern", type: "image", source: { external: { absolutePath: imagePath } }, duration: 1 }]
    });
    const baseClip = createClip({ mediaRef: "pattern", mediaType: "image", startFrame: 0, durationFrames: 30 });
    const blurredClip = createClip({
      ...baseClip,
      effects: [{ id: "blur", type: "blur", enabled: true, params: { radius: { value: 12 } } }]
    });
    const makeTimeline = (clip: typeof baseClip) => createTimeline({
      fps: 30,
      width: 96,
      height: 54,
      tracks: [createTrack({ type: "video", clips: [clip] })]
    });
    const resolvePath = () => imagePath;

    const original = await renderTimelineFrameJpeg(makeTimeline(baseClip), manifest, resolvePath, 0);
    const blurred = await renderTimelineFrameJpeg(makeTimeline(blurredClip), manifest, resolvePath, 0);

    assert.notEqual(blurred.base64, original.base64);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("preview frame rendering applies manual background mask blur", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-preview-mask-blur-"));
  const imagePath = path.join(root, "pattern.png");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "testsrc=size=96x54:rate=1:duration=1",
      "-frames:v", "1",
      imagePath
    ]);

    const manifest = createMediaManifest({
      entries: [{ id: "pattern", name: "Pattern", type: "image", source: { external: { absolutePath: imagePath } }, duration: 1 }]
    });
    const baseClip = createClip({ mediaRef: "pattern", mediaType: "image", startFrame: 0, durationFrames: 30 });
    const maskedClip = createClip({
      ...baseClip,
      effects: [{
        id: "background",
        type: "background",
        enabled: true,
        params: {
          mode: { string: "blur" },
          maskSource: { string: "manual" },
          blur: { value: 10 },
          manualExpand: { value: 0 },
          manualFeather: { value: 0 },
          manualPoints: { string: JSON.stringify([{ x: 0.15, y: 0.15 }, { x: 0.85, y: 0.15 }, { x: 0.5, y: 0.85 }]) }
        }
      }]
    });
    const inverseMaskedClip = createClip({
      ...maskedClip,
      effects: maskedClip.effects?.map((effect) => ({
        ...effect,
        params: { ...effect.params, manualInverted: { string: "true" } }
      }))
    });
    const featheredMaskedClip = createClip({
      ...maskedClip,
      effects: maskedClip.effects?.map((effect) => ({
        ...effect,
        params: { ...effect.params, manualFeather: { value: 12 } }
      }))
    });
    const makeTimeline = (clip: typeof baseClip) => createTimeline({
      fps: 30,
      width: 96,
      height: 54,
      tracks: [createTrack({ type: "video", clips: [clip] })]
    });
    const resolvePath = () => imagePath;

    const original = await renderTimelineFrameJpeg(makeTimeline(baseClip), manifest, resolvePath, 0);
    const masked = await renderTimelineFrameJpeg(makeTimeline(maskedClip), manifest, resolvePath, 0);
    const inverseMasked = await renderTimelineFrameJpeg(makeTimeline(inverseMaskedClip), manifest, resolvePath, 0);
    const featheredMasked = await renderTimelineFrameJpeg(makeTimeline(featheredMaskedClip), manifest, resolvePath, 0);

    assert.notEqual(masked.base64, original.base64);
    assert.notEqual(inverseMasked.base64, masked.base64);

    const decode = (base64: string) => sharp(Buffer.from(base64, "base64")).removeAlpha().raw().toBuffer();
    const [originalPixels, maskedPixels, inversePixels, featheredPixels] = await Promise.all([
      decode(original.base64),
      decode(masked.base64),
      decode(inverseMasked.base64),
      decode(featheredMasked.base64)
    ]);
    const regionDifference = (left: Buffer, right: Buffer, x: number, y: number, width: number, height: number) => {
      let difference = 0;
      for (let row = y; row < y + height; row += 1) {
        for (let column = x; column < x + width; column += 1) {
          const offset = (row * 96 + column) * 3;
          for (let channel = 0; channel < 3; channel += 1) {
            difference += Math.abs(left[offset + channel] - right[offset + channel]);
          }
        }
      }
      return difference / (width * height * 3);
    };
    const normalInsideDifference = regionDifference(originalPixels, maskedPixels, 44, 24, 8, 8);
    const inverseInsideDifference = regionDifference(originalPixels, inversePixels, 44, 24, 8, 8);
    const normalOutsideDifference = regionDifference(originalPixels, maskedPixels, 3, 42, 8, 8);
    const inverseOutsideDifference = regionDifference(originalPixels, inversePixels, 3, 42, 8, 8);

    assert.ok(normalInsideDifference < inverseInsideDifference, "normal mode should keep the selected area sharper");
    assert.ok(inverseOutsideDifference < normalOutsideDifference, "inverse mode should keep the area outside the selection sharper");
    const featherEdgeDifference = regionDifference(maskedPixels, featheredPixels, 40, 5, 16, 8);
    const featherFarInsideDifference = regionDifference(maskedPixels, featheredPixels, 44, 24, 8, 8);
    const featherFarOutsideDifference = regionDifference(maskedPixels, featheredPixels, 3, 42, 8, 8);
    assert.ok(
      featherEdgeDifference > Math.max(featherFarInsideDifference, featherFarOutsideDifference),
      "feathering should soften the mask edge without changing areas far from it"
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("preview frame crop hides an edge without resizing the remaining content", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-preview-crop-"));
  const imagePath = path.join(root, "pattern.png");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "testsrc=size=96x54:rate=1:duration=1",
      "-frames:v", "1",
      imagePath
    ]);
    const manifest = createMediaManifest({
      entries: [{ id: "crop-pattern", name: "Crop Pattern", type: "image", source: { external: { absolutePath: imagePath } }, duration: 1 }]
    });
    const originalClip = createClip({ mediaRef: "crop-pattern", mediaType: "image", startFrame: 0, durationFrames: 30 });
    const croppedClip = createClip({ ...originalClip, crop: { right: 0.4 } });
    const makeTimeline = (clip: typeof originalClip) => createTimeline({
      fps: 30,
      width: 96,
      height: 54,
      backgroundColor: "#000000",
      tracks: [createTrack({ type: "video", clips: [clip] })]
    });
    const original = await renderTimelineFrameJpeg(makeTimeline(originalClip), manifest, () => imagePath, 0);
    const cropped = await renderTimelineFrameJpeg(makeTimeline(croppedClip), manifest, () => imagePath, 0);
    const [originalPixels, croppedPixels] = await Promise.all([
      sharp(Buffer.from(original.base64, "base64")).removeAlpha().raw().toBuffer(),
      sharp(Buffer.from(cropped.base64, "base64")).removeAlpha().raw().toBuffer()
    ]);
    const regionMean = (pixels: Buffer, x: number, y: number, width: number, height: number) => {
      let sum = 0;
      for (let row = y; row < y + height; row += 1) {
        for (let column = x; column < x + width; column += 1) {
          const offset = (row * 96 + column) * 3;
          sum += pixels[offset] + pixels[offset + 1] + pixels[offset + 2];
        }
      }
      return sum / (width * height * 3);
    };
    const leftDifference = Math.abs(regionMean(originalPixels, 8, 18, 12, 12) - regionMean(croppedPixels, 8, 18, 12, 12));
    const croppedRightBrightness = regionMean(croppedPixels, 78, 18, 12, 12);
    assert.ok(leftDifference < 8, "cropping should preserve the scale of pixels that remain visible");
    assert.ok(croppedRightBrightness < 8, "the cropped edge should reveal the canvas background");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("audio rendering applies gain above one hundred percent", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-audio-gain-"));
  const audioPath = path.join(root, "tone.wav");
  const normalPath = path.join(root, "normal.wav");
  const boostedPath = path.join(root, "boosted.wav");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=0.5",
      "-filter:a", "volume=0.2", audioPath
    ]);
    const manifest = createMediaManifest({
      entries: [{ id: "tone", name: "Tone", type: "audio", source: { external: { absolutePath: audioPath } }, duration: 0.5 }]
    });
    const normalClip = createClip({ id: "normal", mediaRef: "tone", mediaType: "audio", startFrame: 0, durationFrames: 15, volume: 1 });
    const boostedClip = createClip({ ...normalClip, id: "boosted", volume: 1.5 });
    const makeTimeline = (clip: typeof normalClip) => createTimeline({ fps: 30, tracks: [createTrack({ type: "audio", clips: [clip] })] });
    await renderAudioSelectionWav(makeTimeline(normalClip), manifest, () => audioPath, [normalClip.id], normalPath);
    await renderAudioSelectionWav(makeTimeline(boostedClip), manifest, () => audioPath, [boostedClip.id], boostedPath);
    const rms = async (filePath: string) => {
      const result = await execFileAsync(ffmpegBinary(), [
        "-v", "error", "-i", filePath, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"
      ], { encoding: "buffer", maxBuffer: 2 * 1024 * 1024 }) as { stdout: Buffer };
      let sumSquares = 0;
      const samples = result.stdout.length / 2;
      for (let offset = 0; offset < result.stdout.length; offset += 2) {
        const sample = result.stdout.readInt16LE(offset) / 32768;
        sumSquares += sample * sample;
      }
      return Math.sqrt(sumSquares / Math.max(1, samples));
    };
    const [normalRms, boostedRms] = await Promise.all([rms(normalPath), rms(boostedPath)]);
    assert.ok(boostedRms > normalRms * 1.4, "150% volume should produce approximately 1.5x signal gain");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function framePixelRgb(videoPath: string, x: number, y: number): Promise<[number, number, number]> {
  const result = await execFileAsync(ffmpegBinary(), [
    "-v", "error",
    "-i", videoPath,
    "-frames:v", "1",
    "-vf", `crop=2:2:${x}:${y},scale=1:1,format=rgb24`,
    "-f", "rawvideo",
    "-"
  ], { encoding: "buffer", maxBuffer: 1024 * 1024 }) as { stdout: Buffer };
  assert.equal(result.stdout.length, 3);
  return [result.stdout[0], result.stdout[1], result.stdout[2]];
}
