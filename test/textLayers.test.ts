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
import { createClip, createMediaManifest, createTimeline, createTrack, type TextStyle, type Timeline } from "../src/core/types.js";
import { ffmpegBinary } from "../src/media/binaries.js";
import { renderCompositeTimelineVideo } from "../src/media/ffmpeg/export.js";
import { renderTimelineFrameJpeg } from "../src/media/ffmpeg/previewFrame.js";

const execFileAsync = promisify(execFile);

const width = 400;
const height = 240;
const noShadow = { enabled: false, color: { r: 0, g: 0, b: 0, a: 1 }, offsetX: 0, offsetY: 0, blur: 0 };
const white = { r: 1, g: 1, b: 1, a: 1 };
const black = { r: 0, g: 0, b: 0, a: 1 };

type Pixel = (x: number, y: number) => number;

async function tempDir(name: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `mapleflow-text-${name}-`));
}

/** The first frame of a video or image as grey levels. */
async function greyFrame(mediaPath: string): Promise<Pixel> {
  const result = await execFileAsync(ffmpegBinary(), [
    "-v", "error", "-i", mediaPath, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"
  ], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }) as { stdout: Buffer };
  assert.equal(result.stdout.length, width * height, "unexpected frame size");
  return (x, y) => result.stdout[y * width + x];
}

function textTimeline(content: string, style: Partial<TextStyle>, withPicture = false): Timeline {
  return createTimeline({
    fps: 10,
    width,
    height,
    tracks: [
      createTrack({
        type: "text",
        clips: [
          createClip({
            mediaRef: "text:test",
            mediaType: "text",
            startFrame: 0,
            durationFrames: 2,
            textContent: content,
            textStyle: { fontSize: 40, shadow: noShadow, ...style }
          })
        ]
      }),
      ...(withPicture
        ? [createTrack({ type: "video", clips: [createClip({ mediaRef: "picture", mediaType: "image", startFrame: 0, durationFrames: 2 })] })]
        : [])
    ]
  });
}

/** Renders one timeline both ways and hands back a pixel reader for each. */
async function bothRenders(timeline: Timeline, directory: string, picturePath?: string): Promise<Array<[string, Pixel]>> {
  const manifest = createMediaManifest({
    entries: picturePath
      ? [{ id: "picture", name: "Picture", type: "image", source: { external: { absolutePath: picturePath } }, duration: 5 }]
      : []
  });
  const resolve = () => picturePath;
  const id = crypto.randomUUID().slice(0, 8);
  const preview = await renderTimelineFrameJpeg(timeline, manifest, resolve, 0);
  assert.equal(preview.warnings, undefined);
  const previewPath = path.join(directory, `preview-${id}.jpg`);
  await fs.writeFile(previewPath, Buffer.from(preview.base64, "base64"));
  const videoPath = path.join(directory, `export-${id}.mp4`);
  await renderCompositeTimelineVideo(timeline, manifest, resolve, videoPath);
  return [["preview", await greyFrame(previewPath)], ["export", await greyFrame(videoPath)]];
}

/** Bounds of everything brighter than mid grey. */
function brightBounds(pixel: Pixel): { left: number; right: number; top: number; bottom: number } {
  const bounds = { left: width, right: -1, top: height, bottom: -1 };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (pixel(x, y) <= 128) continue;
      bounds.left = Math.min(bounds.left, x);
      bounds.right = Math.max(bounds.right, x);
      bounds.top = Math.min(bounds.top, y);
      bounds.bottom = Math.max(bounds.bottom, y);
    }
  }
  assert.ok(bounds.right >= 0, "nothing bright was drawn");
  return bounds;
}

test("a text leaves the picture beneath it in view", async () => {
  const root = await tempDir("transparent");
  try {
    const picturePath = path.join(root, "grey.png");
    await sharp({ create: { width, height, channels: 3, background: { r: 90, g: 90, b: 90 } } }).png().toFile(picturePath);
    const renders = await bothRenders(textTimeline("TITLE", { color: white }, true), root, picturePath);
    for (const [label, pixel] of renders) {
      // The text layer spans the whole frame; only its letters may cover the picture.
      for (const [x, y] of [[10, 10], [390, 230], [200, 40], [20, 120]]) {
        const level = pixel(x, y);
        assert.ok(Math.abs(level - 90) < 12, `${label}: the picture at ${x},${y} reads ${level}, not its own grey`);
      }
      const bright = brightBounds(pixel);
      assert.ok(bright.bottom - bright.top < 60, `${label}: only the letters are white`);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a text box hugs the text with its padding, and keeps one height whatever the letters", async () => {
  const root = await tempDir("box");
  try {
    const box = { enabled: true, color: white, paddingX: 30, paddingY: 10, radius: 0 };
    const style = { color: black, background: box };
    const plain = await bothRenders(textTimeline("nnn", style), root);
    const tall = await bothRenders(textTimeline("Àgj", style), root);
    const bare = await bothRenders(textTimeline("nnn", { color: black, background: { ...box, paddingX: 0, paddingY: 0 } }), root);

    for (let index = 0; index < plain.length; index += 1) {
      const label = plain[index][0];
      const a = brightBounds(plain[index][1]);
      const b = brightBounds(tall[index][1]);
      const c = brightBounds(bare[index][1]);
      // Captions change word many times a second: a box that follows accents and descenders jumps about.
      assert.ok(Math.abs(a.top - b.top) <= 1 && Math.abs(a.bottom - b.bottom) <= 1,
        `${label}: the box moved from ${a.top}-${a.bottom} to ${b.top}-${b.bottom} with taller letters`);
      assert.ok(Math.abs((a.top + a.bottom) / 2 - height / 2) <= 2, `${label}: the box is centred on the clip`);
      assert.ok(Math.abs((a.left + a.right) / 2 - width / 2) <= 2, `${label}: the box is centred sideways`);
      assert.ok(Math.abs((c.left - a.left) - 30) <= 2 && Math.abs((a.right - c.right) - 30) <= 2,
        `${label}: 30 px of padding on each side, measured ${c.left - a.left} and ${a.right - c.right}`);
      assert.ok(Math.abs((c.top - a.top) - 10) <= 2 && Math.abs((a.bottom - c.bottom) - 10) <= 2,
        `${label}: 10 px of padding above and below, measured ${c.top - a.top} and ${a.bottom - c.bottom}`);
    }
    // What the editor shows and what it exports are the same box.
    const preview = brightBounds(plain[0][1]);
    const exported = brightBounds(plain[1][1]);
    for (const edge of ["left", "right", "top", "bottom"] as const) {
      assert.ok(Math.abs(preview[edge] - exported[edge]) <= 2, `${edge}: preview ${preview[edge]}, export ${exported[edge]}`);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a text box can have rounded corners and stay translucent", async () => {
  const root = await tempDir("rounded");
  try {
    const square = { enabled: true, color: white, paddingX: 40, paddingY: 30, radius: 0 };
    const sharpBox = await bothRenders(textTimeline("nnn", { color: black, background: square }), root);
    const rounded = await bothRenders(textTimeline("nnn", { color: black, background: { ...square, radius: 24 } }), root);
    for (let index = 0; index < rounded.length; index += 1) {
      const label = rounded[index][0];
      const bounds = brightBounds(sharpBox[index][1]);
      const round = rounded[index][1];
      // The corners are cut away...
      for (const [x, y] of [[bounds.left + 2, bounds.top + 2], [bounds.right - 2, bounds.top + 2], [bounds.left + 2, bounds.bottom - 2], [bounds.right - 2, bounds.bottom - 2]]) {
        assert.ok(sharpBox[index][1](x, y) > 200, `${label}: the square box fills its corner`);
        assert.ok(round(x, y) < 60, `${label}: the corner at ${x},${y} is not cut away`);
      }
      // ...while the straight edges stay where they were.
      const middleX = Math.round((bounds.left + bounds.right) / 2);
      const middleY = Math.round((bounds.top + bounds.bottom) / 2);
      assert.ok(round(middleX, bounds.top + 2) > 200 && round(middleX, bounds.bottom - 2) > 200, `${label}: top and bottom edges`);
      assert.ok(round(bounds.left + 2, middleY) > 200 && round(bounds.right - 2, middleY) > 200, `${label}: left and right edges`);
    }

    const translucent = await bothRenders(
      textTimeline("nnn", { color: black, background: { ...square, color: { ...white, a: 0.5 }, radius: 24 } }),
      root
    );
    for (const [label, pixel] of translucent) {
      const bounds = brightBounds(sharpBox[label === "preview" ? 0 : 1][1]);
      const level = pixel(bounds.left + 12, Math.round((bounds.top + bounds.bottom) / 2));
      assert.ok(level > 100 && level < 156, `${label}: a half-transparent white box over black reads ${level}`);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the box, shadow and outline of a text can be set and removed through the editor", async () => {
  const root = await tempDir("style-args");
  try {
    const store = await ProjectStore.open(path.join(root, "Style.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    const added = await session.addTexts({
      entries: [{
        content: "WORD",
        startFrame: 0,
        durationFrames: 10,
        shadow: false,
        outline: "#102030",
        box: { color: "#BEBEBE", opacity: 0.8, paddingX: 22, paddingY: 9, radius: 10 }
      }]
    });
    const clipIds = added.addedClipIds as string[];
    const style = () => store.timeline.tracks[0].clips[0].textStyle!;
    assert.equal(style().shadow.enabled, false);
    assert.equal(style().border.enabled, true);
    assert.deepEqual(
      { ...style().background, color: { ...style().background.color, r: 0, g: 0, b: 0 } },
      { enabled: true, color: { r: 0, g: 0, b: 0, a: 0.8 }, paddingX: 22, paddingY: 9, radius: 10 }
    );

    // Changing one field of the box keeps the rest of it.
    await session.setClipProperties({ clipIds, box: { radius: 0 } });
    assert.equal(style().background.radius, 0);
    assert.equal(style().background.paddingX, 22);
    assert.equal(style().background.color.a, 0.8);

    await session.setClipProperties({ clipIds, box: false, outline: false, shadow: true });
    assert.equal(style().background.enabled, false);
    assert.equal(style().border.enabled, false);
    assert.equal(style().shadow.enabled, true);

    // A box asked for without a colour is solid, not the editor's translucent default.
    await session.setClipProperties({ clipIds, box: {} });
    assert.equal(style().background.enabled, true);
    assert.equal(style().background.color.a, 1);

    await assert.rejects(session.setClipProperties({ clipIds, box: { paddingX: -4 } }), /box\.paddingX/);
    await assert.rejects(session.setClipProperties({ clipIds, box: { opacity: 2 } }), /box\.opacity/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
