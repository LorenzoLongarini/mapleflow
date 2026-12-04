import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeTempDirectory } from "../../core/files.js";
import type { Clip, MediaManifest, MediaManifestEntry, Timeline } from "../../core/types.js";
import { clipEndFrame, containsTimelineFrame, cropAt, opacityAt, transformAt } from "../../core/timeline.js";
import { manualBackgroundEffect, writeManualMaskPgm } from "./backgroundMask.js";
import {
  alphaPreservingDecoderArgs,
  effectNumber,
  isVideoProxyPath,
  layerRotation,
  loopPhaseSeconds,
  renderBox,
  scaleToFitFilter,
  timelineBackgroundColor,
  transparentCanvasSource,
  visualCropFilter,
  visualEffectsFilter
} from "./filters.js";
import { inspectMediaFile } from "../ffprobe.js";
import { round, runFfmpeg } from "./run.js";
import { textLayerFilter } from "./text.js";
import type { EncodedImage } from "./thumbnails.js";
import { buttBackwardExtension, buttCrossfadeExtension, effectiveExportClip } from "./transitions.js";

export interface TimelineFrameImage extends EncodedImage {
  /** One line per layer that could not be drawn; the frame shows the rest. */
  warnings?: string[];
}

export async function renderTimelineFrameJpeg(
  timeline: Timeline,
  manifest: MediaManifest,
  resolvePath: (entry: MediaManifestEntry) => string | undefined,
  frame: number
): Promise<TimelineFrameImage> {
  const safeFrame = Math.max(0, Math.floor(frame));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-preview-"));
  try {
    const layers: string[] = [];
    const warnings: string[] = [];
    const visible = timeline.tracks
      .map((track, trackIndex) => ({ track, trackIndex }))
      .filter(({ track }) => track.type !== "audio" && !track.hidden)
      .flatMap(({ track, trackIndex }) =>
        track.clips.map((clip) => ({ clip: effectiveExportClip(track, clip), track, trackIndex }))
      )
      .filter(({ clip, track }) =>
        clip.mediaType !== "audio" &&
        safeFrame >= clip.startFrame - buttBackwardExtension(track, clip) &&
        safeFrame < clipEndFrame(clip) + buttCrossfadeExtension(track, clip)
      )
      .map((entry) => ({ ...entry, held: !containsTimelineFrame(entry.clip, safeFrame) }))
      .sort((a, b) => b.trackIndex - a.trackIndex || Number(b.held) - Number(a.held));

    for (const [index, { clip }] of visible.entries()) {
      // One broken layer must not blank the frame, but it must not vanish
      // without a word either: the caller is told which clip is missing.
      try {
        const layer = await renderClipFrameLayer(timeline, manifest, clip, safeFrame, resolvePath, dir, index);
        if (layer) layers.push(layer);
      } catch (error) {
        const reason = error instanceof Error ? error.message.split("\n").slice(0, 2).join(" ") : String(error);
        warnings.push(`Clip ${clip.id} could not be drawn: ${reason}`);
      }
    }

    const out = path.join(dir, "preview.jpg");
    await composeLayers(timeline, layers, out);
    return {
      timestamp: safeFrame / timeline.fps,
      base64: (await fs.readFile(out)).toString("base64"),
      mediaType: "image/jpeg",
      ...(warnings.length > 0 ? { warnings } : {})
    };
  } finally {
    await removeTempDirectory(dir);
  }
}

/**
 * Draws one clip on a transparent canvas the size of the project. The filter
 * chain mirrors the export's - fit into the clip box, crop, effects, rotation
 * about the box centre - so a frame checked here is the frame that is exported.
 */
async function renderClipFrameLayer(
  timeline: Timeline,
  manifest: MediaManifest,
  clip: Clip,
  frame: number,
  resolvePath: (entry: MediaManifestEntry) => string | undefined,
  dir: string,
  index: number
): Promise<string | undefined> {
  const opacity = opacityAt(clip, frame);
  if (opacity <= 0) return undefined;
  const out = path.join(dir, `layer-${index}.png`);
  const canvas = transparentCanvasSource(timeline.width, timeline.height, "d=1");
  const box = renderBox(timeline, clip, frame);
  const transform = transformAt(clip, frame);
  const rotation = layerRotation(box.width, box.height, transform.rotation);
  const cropFilter = visualCropFilter(cropAt(clip, frame), box.width, box.height);
  const effectsF = visualEffectsFilter(clip);

  let inputArgs: string[];
  let source: string;
  let maskFile: string | undefined;
  const background = clip.mediaType === "text" ? undefined : manualBackgroundEffect(clip);

  if (clip.mediaType === "text") {
    // The text is drawn on a project-sized canvas that is then scaled into
    // the clip box, so the font is enlarged by the same factor first.
    const textBoost = Math.min(50, Math.max(1e-3, timeline.height / Math.max(2, box.height)));
    inputArgs = ["-f", "lavfi", "-i", canvas];
    source = `[0:v]${await textLayerFilter(timeline, clip, opacity, dir, `layer-${index}`, 1, textBoost)},`;
  } else {
    const asset = manifest.entries.find((entry) => entry.id === clip.mediaRef);
    const filePath = asset ? resolvePath(asset) : undefined;
    if (!asset || !filePath) return undefined;
    if (asset.type !== "image" && asset.type !== "video" && asset.type !== "lottie") return undefined;

    const sourceSeconds = Math.max(0, (clip.trimStartFrame + (frame - clip.startFrame) * clip.speed) / timeline.fps);
    if (background) {
      maskFile = path.join(dir, `mask-${index}.pgm`);
      await writeManualMaskPgm(maskFile, box.width, box.height, background, Math.min(timeline.width, timeline.height));
    }
    const looping = asset.type === "lottie" && isVideoProxyPath(filePath);
    inputArgs = asset.type === "video"
      ? [...await alphaPreservingDecoderArgs(filePath), "-ss", String(sourceSeconds), "-i", filePath]
      : looping
        ? ["-ss", String(loopPhaseSeconds(sourceSeconds, (await inspectMediaFile(filePath, "video")).duration ?? asset.duration)), "-i", filePath]
        : ["-i", filePath];
    const animatedSeek = asset.animated
      ? `trim=start=${loopPhaseSeconds(sourceSeconds, asset.duration)},setpts=PTS-STARTPTS,`
      : "";
    const flips = `${transform.flipHorizontal ? "hflip," : ""}${transform.flipVertical ? "vflip," : ""}`;
    // After a seek some recordings (phone HEVC with an edit list) hand over their
    // first frame with a late timestamp. The canvas it is laid on lasts one
    // second, so that frame would arrive after the picture was already written.
    const rebase = asset.type === "video" ? "setpts=PTS-STARTPTS," : "";
    source = `[0:v]${rebase}${animatedSeek}${flips}`;
  }

  const prepared = `${source}${scaleToFitFilter(box.width, box.height)},` +
    `pad=${box.width}:${box.height}:(ow-iw)/2:(oh-ih)/2:color=black@0,` +
    `${cropFilter}${effectsF}format=rgba`;
  const place = `[1:v][asset]overlay=${box.x - rotation.offsetX}:${box.y - rotation.offsetY}:format=auto,format=rgba[out]`;
  const filter = background && maskFile
    ? [
        `${prepared},split=2[bgsrc][fg];`,
        `[bgsrc]boxblur=${round(Math.max(0.1, effectNumber(background, "blur", 14)))}:1[bg];`,
        `[2:v]scale=${box.width}:${box.height},format=gray[mask];`,
        "[fg][mask]alphamerge[person];",
        `[bg][person]overlay=0:0:format=auto,format=rgba,${rotation.filter}colorchannelmixer=aa=${round(opacity)}[asset];`,
        place
      ].join("")
    : `${prepared},${rotation.filter}colorchannelmixer=aa=${round(opacity)}[asset];${place}`;

  await runFfmpeg([
    "-y",
    ...inputArgs,
    "-f",
    "lavfi",
    "-i",
    canvas,
    ...(maskFile ? ["-i", maskFile] : []),
    "-filter_complex",
    filter,
    "-map",
    "[out]",
    "-frames:v",
    "1",
    out
  ]);
  return out;
}

async function composeLayers(timeline: Timeline, layers: string[], out: string): Promise<void> {
  if (layers.length === 0) {
    await runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${timelineBackgroundColor(timeline)}:s=${timeline.width}x${timeline.height}:d=1`,
      "-frames:v",
      "1",
      "-q:v",
      "3",
      out
    ]);
    return;
  }
  const inputs = layers.flatMap((layer) => ["-i", layer]);
  const overlays: string[] = [`[0:v]format=rgba[base]`];
  let previous = "base";
  for (let index = 0; index < layers.length; index += 1) {
    const label = index === layers.length - 1 ? "out" : `v${index}`;
    overlays.push(`[${previous}][${index + 1}:v]overlay=0:0:format=auto[${label}]`);
    previous = label;
  }
  await runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${timelineBackgroundColor(timeline)}:s=${timeline.width}x${timeline.height}:d=1`,
    ...inputs,
    "-filter_complex",
    overlays.join(";"),
    "-map",
    "[out]",
    "-frames:v",
    "1",
    "-q:v",
    "3",
    out
  ]);
}
