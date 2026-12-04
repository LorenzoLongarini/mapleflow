import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeTempDirectory } from "../../core/files.js";
import type { Clip, MediaManifest, MediaManifestEntry, Timeline } from "../../core/types.js";
import { clipEndFrame, cropAt, rawOpacityAt, timelineTotalFrames, transformAt } from "../../core/timeline.js";
import { renderAudioMix } from "./audio.js";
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
import { round, runFfmpeg, throwIfAborted } from "./run.js";
import { textLayerFilter } from "./text.js";
import { buttBackwardExtension, buttCrossfadeExtension, effectiveExportClip, fadeLayerFilter } from "./transitions.js";

export type ExportProgressCallback = (fraction: number, stage: string) => void;

export async function renderCompositeTimelineVideo(
  timeline: Timeline,
  manifest: MediaManifest,
  resolvePath: (entry: MediaManifestEntry) => string | undefined,
  outputPath: string,
  onProgress?: ExportProgressCallback,
  signal?: AbortSignal
): Promise<{ outputPath: string; durationSeconds: number; renderedSegments: number; note?: string }> {
  throwIfAborted(signal);
  const exportFormat = exportFormatForPath(outputPath);
  const totalFrames = timelineTotalFrames(timeline);
  if (totalFrames <= 0) throw new Error("Timeline is empty.");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-render-"));
  // Files can be regenerated or replaced between exports.
  proxyLoopCache.clear();
  readableImageCache.clear();
  const progress = (fraction: number, stage: string) => {
    try { onProgress?.(Math.max(0, Math.min(1, fraction)), stage); } catch { /* Progress is best-effort. */ }
  };
  try {
    const boundaries = computeExportBoundaries(timeline, totalFrames);
    const segments: string[] = [];
    progress(0, "Rendering video");

    // Video segments account for 0-85% of the bar, weighted by duration.
    let renderedFrames = 0;
    for (let i = 0; i < boundaries.length - 1; i++) {
      throwIfAborted(signal);
      const segStart = boundaries[i];
      const segEnd = boundaries[i + 1];
      if (segEnd <= segStart) continue;
      const segPath = path.join(dir, `seg-${i}.mp4`);
      await renderVisualSegment(timeline, manifest, resolvePath, segStart, segEnd, segPath, signal);
      try {
        await fs.stat(segPath);
        segments.push(segPath);
      } catch { /* skip missing segments */ }
      renderedFrames += segEnd - segStart;
      progress((renderedFrames / totalFrames) * 0.85, "Rendering video");
    }

    if (segments.length === 0) {
      segments.push(await renderBlackSegment(timeline, totalFrames, dir, 0, signal));
    }

    progress(0.85, "Joining segments");
    const videoOnlyPath = path.join(dir, "video_only.mp4");
    const listPath = path.join(dir, "concat.txt");
    await fs.writeFile(listPath, segments.map((s) => `file '${s.replaceAll("'", "'\\''")}'`).join("\n"), "utf8");
    await runFfmpeg(["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", videoOnlyPath], {
      timeoutMs: exportTimeoutMs(timeline, totalFrames), signal
    });

    progress(0.9, "Mixing audio");
    const audioPath = await renderAudioMix(timeline, manifest, resolvePath, totalFrames, dir, signal);
    progress(0.97, "Finalizing");
    if (exportFormat === "mp4") {
      if (audioPath) {
        // The mix is already as long as the timeline. "-shortest" on copied
        // streams stops at the audio's last packet in decode order, which
        // drops the final reordered frames of the picture.
        await runFfmpeg([
          "-y", "-i", videoOnlyPath, "-i", audioPath,
          "-c:v", "copy", "-c:a", "copy", "-t", String(totalFrames / timeline.fps), outputPath
        ], {
          timeoutMs: exportTimeoutMs(timeline, totalFrames), signal
        });
      } else {
        await moveFile(videoOnlyPath, outputPath);
      }
    } else {
      // Segments deliberately use H.264 MP4 so they can be joined quickly.
      // The final pass is the only VP9 encode, keeping WebM export reliable
      // without multiplying the cost for every composite segment.
      const finalArgs = ["-y", "-i", videoOnlyPath];
      if (audioPath) finalArgs.push("-i", audioPath);
      finalArgs.push(...encodeWebmArgs());
      if (!audioPath) finalArgs.push("-an");
      if (audioPath) finalArgs.push("-shortest");
      finalArgs.push(outputPath);
      await runFfmpeg(finalArgs, { timeoutMs: exportTimeoutMs(timeline, totalFrames) * 2, signal });
    }
    progress(1, "Done");

    return {
      outputPath,
      durationSeconds: totalFrames / timeline.fps,
      renderedSegments: segments.length,
      note: `Composite Windows renderer: overlapping clips composited per segment; audio mixed from all audio tracks; ${exportFormat.toUpperCase()} output.`
    };
  } finally {
    await removeTempDirectory(dir);
  }
}

/**
 * The render happens in the system temp folder, which is often on another
 * drive than the destination, and a rename cannot cross volumes.
 */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "EXDEV")) throw error;
    await fs.copyFile(from, to);
  }
}

function computeExportBoundaries(timeline: Timeline, totalFrames: number): number[] {
  const set = new Set([0, totalFrames]);
  // Process startup and decoding dominate small segments. Cuts and animation
  // samples are still explicit boundaries, so longer static spans can render
  // as fewer FFmpeg jobs without losing layer ordering.
  const maxSegmentFrames = Math.max(1, Math.round(timeline.fps * 20));
  for (let frame = maxSegmentFrames; frame < totalFrames; frame += maxSegmentFrames) {
    set.add(frame);
  }
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      set.add(clip.startFrame);
      set.add(clipEndFrame(clip));
      // Fades render per-frame inside the segment filtergraph (fadeLayerFilter),
      // so fade regions need no extra segment boundaries — except the edges of
      // butt-cut crossfade hold windows, where the held clip enters or leaves.
      if (clip.fadeInFrames > 0) set.add(clip.startFrame + clip.fadeInFrames);
      if (clip.fadeOutFrames > 0) set.add(Math.max(0, clipEndFrame(clip) - clip.fadeOutFrames));
      for (const keyframeFrame of clipKeyframeFrames(clip)) {
        const timelineFrame = clip.startFrame + keyframeFrame;
        if (timelineFrame > clip.startFrame && timelineFrame < clipEndFrame(clip)) set.add(timelineFrame);
      }
      // Motion keyframes (position/scale/rotation/crop) drive transitions:
      // sample their span densely (~15 steps/s) or the exported movement
      // would step at the coarse fps/4 grid below.
      const motionFrames = [
        ...(clip.positionTrack?.keyframes ?? []),
        ...(clip.scaleTrack?.keyframes ?? []),
        ...(clip.rotationTrack?.keyframes ?? []),
        ...(clip.cropTrack?.keyframes ?? [])
      ].map((keyframe) => keyframe.frame);
      if (motionFrames.length >= 2) {
        const first = Math.min(...motionFrames);
        const last = Math.max(...motionFrames);
        const motionStep = Math.max(1, Math.round(timeline.fps / 15));
        for (let frame = first; frame <= last; frame += motionStep) {
          const timelineFrame = clip.startFrame + frame;
          if (timelineFrame > clip.startFrame && timelineFrame < clipEndFrame(clip)) set.add(timelineFrame);
        }
      }
      if (hasExportSampledAnimation(clip)) {
        const step = Math.max(1, Math.round(timeline.fps / 4));
        for (let frame = clip.startFrame + step; frame < clipEndFrame(clip); frame += step) {
          set.add(frame);
        }
      }
    }
  }
  return [...set].sort((a, b) => a - b);
}

function clipKeyframeFrames(clip: Clip): number[] {
  const frames = [
    ...(clip.opacityTrack?.keyframes ?? []),
    ...(clip.positionTrack?.keyframes ?? []),
    ...(clip.scaleTrack?.keyframes ?? []),
    ...(clip.rotationTrack?.keyframes ?? []),
    ...(clip.cropTrack?.keyframes ?? []),
    ...(clip.volumeTrack?.keyframes ?? [])
  ].map((keyframe) => keyframe.frame);
  return [...new Set(frames)];
}

function hasExportSampledAnimation(clip: Clip): boolean {
  return Boolean(
    clip.opacityTrack?.keyframes.length ||
    clip.positionTrack?.keyframes.length ||
    clip.scaleTrack?.keyframes.length ||
    clip.rotationTrack?.keyframes.length ||
    clip.cropTrack?.keyframes.length
  );
}

async function renderVisualSegment(
  timeline: Timeline,
  manifest: MediaManifest,
  resolvePath: (entry: MediaManifestEntry) => string | undefined,
  segStart: number,
  segEnd: number,
  out: string,
  signal?: AbortSignal
): Promise<void> {
  const segDuration = (segEnd - segStart) / timeline.fps;
  const args: string[] = ["-y"];
  let inputCount = 0;

  // Collect visual clips: higher trackIndex = background, lower trackIndex = foreground.
  // A clip is also held past its end under the fade-in window of a clip butted
  // against it, turning the fade into a true crossfade instead of a dip to black.
  const clipEntries = timeline.tracks
    .map((track, trackIndex) => ({ track, trackIndex }))
    .filter(({ track }) => !track.hidden && track.type !== "audio")
    .flatMap(({ track, trackIndex }) =>
      track.clips
        .map((clip) => effectiveExportClip(track, clip))
        .filter((clip) =>
          clip.mediaType !== "audio" &&
          clip.startFrame - buttBackwardExtension(track, clip) <= segStart &&
          clipEndFrame(clip) + buttCrossfadeExtension(track, clip) >= segEnd
        )
        .map((clip) => ({
          clip,
          trackIndex,
          // A clip rendering outside its own range is a crossfade hold: it
          // must sit UNDER the clip that owns this part of the timeline.
          held: clip.startFrame > segStart || clipEndFrame(clip) < segEnd
        }))
    )
    .sort((a, b) => b.trackIndex - a.trackIndex || Number(b.held) - Number(a.held));

  const visualLayers: Array<{ clip: Clip; inputIdx: number | null; maskIdx?: number }> = [];
  for (const { clip } of clipEntries) {
    if (clip.mediaType === "text") {
      args.push(
        "-f", "lavfi", "-t", String(segDuration), "-i",
        transparentCanvasSource(timeline.width, timeline.height, `r=${timeline.fps}:d=${segDuration}`)
      );
      visualLayers.push({ clip, inputIdx: inputCount++ });
      continue;
    }
    const asset = manifest.entries.find((e) => e.id === clip.mediaRef);
    const filePath = asset ? resolvePath(asset) : undefined;
    if (!asset || !filePath) {
      visualLayers.push({ clip, inputIdx: null });
      continue;
    }
    const sourceStart = Math.max(
      0,
      ((clip.trimStartFrame ?? 0) + (segStart - clip.startFrame) * Math.max(clip.speed ?? 1, 0.0001)) / timeline.fps
    );
    if (asset.type === "video") {
      args.push(
        ...await alphaPreservingDecoderArgs(filePath),
        "-ss", String(sourceStart),
        "-t", String(segDuration * Math.max(clip.speed ?? 1, 0.0001)),
        "-i", filePath
      );
    } else if (asset.animated || (asset.type === "lottie" && isVideoProxyPath(filePath))) {
      // A short animation that loops for as long as the clip lasts. Each
      // segment picks the loop up where the previous one left it; starting
      // from zero made the sticker jump back at every segment boundary.
      const loopSeconds = isVideoProxyPath(filePath) ? await proxyLoopSeconds(filePath) ?? asset.duration : asset.duration;
      args.push(
        "-stream_loop", "-1",
        "-ss", String(loopPhaseSeconds(sourceStart, loopSeconds)),
        "-t", String(segDuration),
        "-i", filePath
      );
    } else {
      if (asset.type === "image") await requireReadableImage(filePath, asset.name);
      args.push("-loop", "1", "-t", String(segDuration), "-i", filePath);
    }
    const inputIdx = inputCount++;
    const background = manualBackgroundEffect(clip);
    let maskIdx: number | undefined;
    if (background) {
      const box = renderBox(timeline, clip, segStart);
      const maskFile = path.join(path.dirname(out), `mask-${clip.id}-${segStart}.pgm`);
      await writeManualMaskPgm(maskFile, box.width, box.height, background, Math.min(timeline.width, timeline.height));
      args.push("-loop", "1", "-t", String(segDuration), "-i", maskFile);
      maskIdx = inputCount++;
    }
    visualLayers.push({ clip, inputIdx, maskIdx });
  }

  // Project background. It remains visible wherever a resized or moved layer
  // does not cover the final canvas.
  args.push(
    "-f", "lavfi", "-i",
    `color=c=${timelineBackgroundColor(timeline)}:s=${timeline.width}x${timeline.height}:r=${timeline.fps}:d=${segDuration}`
  );
  const bgIdx = inputCount++;

  const filters: string[] = [];
  let prevV = `${bgIdx}:v`;
  let layerCount = 0;

  for (const { clip, inputIdx, maskIdx } of visualLayers) {
    if (inputIdx === null) continue;
    const box = renderBox(timeline, clip, segStart);
    // Fades are applied per-frame by fadeLayerFilter below; the sampled base
    // opacity must exclude them or the first slice of a fade-in would render
    // the whole segment fully transparent (a black flash right at the cut).
    const opacity = round(rawOpacityAt(clip, segStart));
    const fadeF = fadeLayerFilter(timeline, clip, segStart, segEnd);
    const crop = cropAt(clip, segStart);
    const cropF = visualCropFilter(crop, box.width, box.height);
    const transform = transformAt(clip, segStart);
    const flipF = `${transform.flipHorizontal ? "hflip," : ""}${transform.flipVertical ? "vflip," : ""}`;
    const rotation = layerRotation(box.width, box.height, transform.rotation);
    const speed = Math.max(clip.speed ?? 1, 0.0001);
    // Input seeks can leave the first decoded frame with a small positive PTS
    // (especially when 29.97 fps phone footage is edited on a 30 fps timeline).
    // Framesync would expose the black canvas until that timestamp, producing a
    // one-frame flash at the beginning of every rendered segment/cut. Rebase
    // every layer to zero before applying its playback speed.
    const timingF = clip.mediaType === "video" && Math.abs(speed - 1) > 0.001
      ? `setpts=(PTS-STARTPTS)/${round(speed)},`
      : "setpts=PTS-STARTPTS,";
    // Sources whose frame rate differs from the timeline (29.97 phone footage,
    // 25 fps default image loops) feed overlay's framesync off-grid timestamps
    // and the joined export gains an extra duplicated frame per segment — a
    // visible stutter at every cut plus growing A/V drift. Regrid each layer
    // to the timeline rate before compositing.
    const fpsF = `fps=${timeline.fps},`;
    // The text canvas is timeline-sized and later scaled down into the clip
    // box; boost the font size by the same factor so the rendered text
    // matches what the preview shows.
    const textBoost = Math.min(50, Math.max(1e-3, timeline.height / Math.max(2, box.height)));
    const textF = clip.mediaType === "text"
      ? `${await textLayerFilter(timeline, clip, opacity, path.dirname(out), `${clip.id}-${segStart}`, segDuration, textBoost)},`
      : "";
    const effectsF = visualEffectsFilter(clip);
    const vIn = `vi${layerCount}`;
    const vOut = `vo${layerCount}`;
    const prepared = `[${inputIdx}:v]${timingF}${fpsF}${flipF}${textF}` +
      `${scaleToFitFilter(box.width, box.height)},` +
      `pad=${box.width}:${box.height}:(ow-iw)/2:(oh-ih)/2:color=black@0,` +
      `${cropF}${effectsF}format=rgba`;
    const background = manualBackgroundEffect(clip);
    if (background && maskIdx !== undefined) {
      filters.push(`${prepared},split=2[bgsrc${layerCount}][fg${layerCount}]`);
      filters.push(`[bgsrc${layerCount}]boxblur=${round(Math.max(0.1, effectNumber(background, "blur", 14)))}:1[bg${layerCount}]`);
      filters.push(`[${maskIdx}:v]scale=${box.width}:${box.height},format=gray[mask${layerCount}]`);
      filters.push(`[fg${layerCount}][mask${layerCount}]alphamerge[person${layerCount}]`);
      filters.push(`[bg${layerCount}][person${layerCount}]overlay=0:0:shortest=1,format=rgba,${rotation.filter}${fadeF}colorchannelmixer=aa=${opacity}[${vIn}]`);
    } else {
      filters.push(`${prepared},${rotation.filter}${fadeF}colorchannelmixer=aa=${opacity}[${vIn}]`);
    }
    filters.push(
      `[${prevV}][${vIn}]overlay=${box.x - rotation.offsetX}:${box.y - rotation.offsetY}:format=auto[${vOut}]`
    );
    prevV = vOut;
    layerCount++;
  }

  if (filters.length > 0) args.push("-filter_complex", filters.join(";"));
  args.push("-map", layerCount > 0 ? `[${prevV}]` : `${bgIdx}:v`);
  // Concat joins segments back to back, so every segment must contribute its
  // exact frame count or cuts stutter and audio drifts.
  args.push("-frames:v", String(segEnd - segStart));
  args.push(...encodeVideoArgs(timeline), out);
  await runFfmpeg(args, { timeoutMs: renderSegmentTimeoutMs(timeline, segDuration, visualLayers.length), signal });
}

const readableImageCache = new Map<string, Promise<boolean>>();

/**
 * A still image is looped for the length of its segment, and FFmpeg loops a
 * file it cannot decode forever, failing on every pass. A damaged or replaced
 * image is refused by name before that can stall the export.
 */
async function requireReadableImage(filePath: string, name: string): Promise<void> {
  let readable = readableImageCache.get(filePath);
  if (!readable) {
    readable = inspectMediaFile(filePath, "image").then((metadata) => Boolean(metadata.sourceWidth && metadata.sourceHeight));
    readableImageCache.set(filePath, readable);
  }
  if (!await readable) throw new Error(`The image "${name}" cannot be read (${filePath}). Relink or remove it, then export again.`);
}

/** One probe per proxy file, however many segments of an export use it. */
const proxyLoopCache = new Map<string, Promise<number | undefined>>();

function proxyLoopSeconds(filePath: string): Promise<number | undefined> {
  let pending = proxyLoopCache.get(filePath);
  if (!pending) {
    pending = inspectMediaFile(filePath, "video").then((metadata) => metadata.duration);
    proxyLoopCache.set(filePath, pending);
  }
  return pending;
}

async function renderBlackSegment(timeline: Timeline, frames: number, dir: string, index: number, signal?: AbortSignal): Promise<string> {
  const out = path.join(dir, `segment-${index}.mp4`);
  await runFfmpeg([
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${timelineBackgroundColor(timeline)}:s=${timeline.width}x${timeline.height}:r=${timeline.fps}:d=${frames / timeline.fps}`,
    ...encodeVideoArgs(timeline),
    out
  ], { signal });
  return out;
}

function encodeVideoArgs(timeline: Timeline): string[] {
  return [
    "-r", String(timeline.fps),
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-crf", "17",
    "-preset", "fast",
    "-threads", "0",
    "-movflags", "+faststart"
  ];
}

function encodeWebmArgs(): string[] {
  return [
    "-c:v", "libvpx-vp9", "-pix_fmt", "yuv420p", "-crf", "32", "-b:v", "0",
    "-row-mt", "1", "-deadline", "good", "-cpu-used", "5", "-threads", "0",
    "-c:a", "libopus", "-b:a", "160k"
  ];
}

function exportFormatForPath(outputPath: string): "mp4" | "webm" {
  const extension = path.extname(outputPath).toLowerCase();
  if (extension === ".webm") return "webm";
  if (!extension || extension === ".mp4") return "mp4";
  throw new Error("Video export supports MP4 and WebM files.");
}

function renderSegmentTimeoutMs(timeline: Timeline, durationSeconds: number, layerCount: number): number {
  const pixels = Math.max(1, timeline.width * timeline.height);
  const hdScale = pixels / (1920 * 1080);
  const complexity = Math.max(1, layerCount) * Math.max(1, hdScale);
  return Math.round(Math.max(120_000, durationSeconds * 30_000 * complexity));
}

function exportTimeoutMs(timeline: Timeline, totalFrames: number): number {
  return Math.round(Math.max(120_000, (totalFrames / timeline.fps) * 10_000));
}
