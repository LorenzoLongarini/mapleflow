import { existsSync } from "node:fs";
import { ToolError } from "../../core/errors.js";
import { clipEndFrame, timelineTotalFrames } from "../../core/timeline.js";
import { allClips } from "../../core/tracks.js";
import type { ClipType } from "../../core/types.js";
import { readCache, writeCache } from "../../media/cache.js";
import { renderTimelineFrameJpeg } from "../../media/ffmpeg/previewFrame.js";
import { encodeImagePreview, extractJpegFrames, renderWaveformPng } from "../../media/ffmpeg/thumbnails.js";
import { inspectMediaFile } from "../../media/ffprobe.js";
import { optionalInt, optionalNumber, stringValue } from "./args.js";
import type { SessionContext } from "./context.js";

export async function inspectMedia(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const mediaRef = stringValue(args.mediaRef, "mediaRef");
  const asset = ctx.asset(mediaRef);
  const resolvedPath = ctx.resolveMediaPath(asset.source);
  const filePath = resolvedPath && existsSync(resolvedPath) ? resolvedPath : undefined;
  const metadata = filePath ? await inspectMediaFile(filePath, asset.type) : {};
  const startSeconds = optionalNumber(args.startSeconds, "startSeconds");
  const endSeconds = optionalNumber(args.endSeconds, "endSeconds");
  const maxFrames = optionalInt(args.maxFrames, "maxFrames") ?? 6;
  const maxDimension = optionalInt(args.maxDimension, "maxDimension");
  const waveformWidth = optionalInt(args.waveformWidth, "waveformWidth");
  const waveformHeight = optionalInt(args.waveformHeight, "waveformHeight");
  const includeVisual = args.includeVisual === undefined || Boolean(args.includeVisual);
  const includeWaveform = args.includeWaveform === undefined || Boolean(args.includeWaveform);

  let visual: unknown[] = [];
  if (filePath && includeVisual) {
    // The cache holds one default-sized thumbnail per asset, so only a
    // request for exactly that may be answered from it or fill it. Several
    // frames, a time window or a custom size always sample the file.
    const wantsThumbnail = !startSeconds && !endSeconds && maxDimension === undefined
      && (asset.type === "image" || maxFrames <= 1);
    const cachedThumb = wantsThumbnail ? await readCache(ctx.projectPath, asset.id, filePath, "thumb") : null;
    if (cachedThumb) {
      visual = [{ timestamp: 0, base64: cachedThumb, mediaType: "image/jpeg" }];
    } else {
      const metadataDuration = typeof metadata.duration === "number" && Number.isFinite(metadata.duration)
        ? metadata.duration
        : undefined;
      visual = await inspectVisualMedia(filePath, asset.type, {
        startSeconds,
        endSeconds: endSeconds ?? metadataDuration,
        maxFrames,
        maxDimension
      });
      if (visual.length > 0 && wantsThumbnail) {
        const first = visual[0] as { base64?: string };
        if (first.base64) await writeCache(ctx.projectPath, asset.id, filePath, "thumb", first.base64);
      }
    }
  }

  let waveform: unknown = undefined;
  if (filePath && includeWaveform && (asset.type === "audio" || asset.hasAudio)) {
    if (waveformWidth !== undefined && waveformWidth <= 0) throw new ToolError("waveformWidth must be > 0");
    if (waveformHeight !== undefined && waveformHeight <= 0) throw new ToolError("waveformHeight must be > 0");
    const customWaveform = waveformWidth !== undefined || waveformHeight !== undefined;
    const cachedWave = customWaveform ? null : await readCache(ctx.projectPath, asset.id, filePath, "wave");
    if (cachedWave) {
      // The cache holds what renderWaveformPng produced, which is an SVG.
      waveform = { timestamp: 0, base64: cachedWave, mediaType: "image/svg+xml", width: 3200, height: 220 };
    } else {
      waveform = await renderWaveformPng(filePath, {
        ...(waveformWidth !== undefined ? { width: waveformWidth } : {}),
        ...(waveformHeight !== undefined ? { height: waveformHeight } : {})
      }).catch(() => undefined);
      const w = waveform as { base64?: string } | undefined;
      if (w?.base64 && !customWaveform) await writeCache(ctx.projectPath, asset.id, filePath, "wave", w.base64);
    }
  }

  return {
    asset,
    resolvedPath,
    status: filePath ? "online" : "offline",
    metadata,
    visual,
    waveform,
    note: "Sampled frames and the waveform are returned as image content blocks when FFmpeg can decode the file. Use get_transcript for speech."
  };
}

export function inspectTimeline(ctx: SessionContext, args: Record<string, unknown>): Record<string, unknown> {
  const totalFrames = timelineTotalFrames(ctx.timeline);
  const startFrame = optionalInt(args.startFrame, "startFrame") ?? 0;
  const endFrame = optionalInt(args.endFrame, "endFrame");
  const maxFrames = optionalInt(args.maxFrames, "maxFrames") ?? 6;
  const frames = endFrame === undefined
    ? [startFrame]
    : sampleFrames(startFrame, Math.min(endFrame, totalFrames), Math.max(1, Math.min(maxFrames, 12)));
  return {
    fps: ctx.timeline.fps,
    width: ctx.timeline.width,
    height: ctx.timeline.height,
    totalFrames,
    frameNumbers: frames,
    frames: frames.map((frame) => ({
      frame,
      visibleClips: allClips(ctx.timeline)
        .filter(({ clip }) => frame >= clip.startFrame && frame < clipEndFrame(clip))
        .map(({ trackIndex, clip }) => ({
          trackIndex,
          clipId: clip.id,
          mediaRef: clip.mediaRef,
          mediaType: clip.mediaType,
          startFrame: clip.startFrame,
          durationFrames: clip.durationFrames,
          opacity: clip.opacity,
          transform: clip.transform,
          textContent: clip.textContent
        }))
    })),
    note: "Windows port returns compositing metadata here. Use render_preview_frame from the UI server for a rendered frame preview."
  };
}

export async function renderPreviewFrame(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const frame = optionalInt(args.frame, "frame") ?? 0;
  const cached = ctx.previewFrameCache.get(frame);
  if (cached) return { ...cached, cached: true };
  const timeline = ctx.timeline;
  const revision = ctx.revision;
  const image = await renderTimelineFrameJpeg(
    timeline,
    ctx.manifest,
    (entry) => ctx.resolveRenderPath(entry),
    frame
  );
  const rendered = {
    frame,
    fps: timeline.fps,
    width: timeline.width,
    height: timeline.height,
    image,
    note: "Windows preview compositor renders visible image/video/text layers for a single frame. Audio is not included in still-frame previews."
  };
  // The project may have been edited, undone or reloaded while FFmpeg was
  // rendering: that frame is still the answer to this request, but it must
  // not be served again for the newer timeline.
  if (ctx.timeline === timeline && ctx.revision === revision) {
    ctx.previewFrameCache.set(frame, rendered);
    trimCache(ctx.previewFrameCache, 48);
  }
  return { ...rendered, cached: false };
}

async function inspectVisualMedia(
  filePath: string,
  type: ClipType,
  options: { startSeconds?: number; endSeconds?: number; maxFrames: number; maxDimension?: number }
): Promise<unknown[]> {
  if (type === "image") return [await encodeImagePreview(filePath).catch(() => undefined)].filter(Boolean);
  if (type === "video" || type === "lottie") return extractJpegFrames(filePath, options).catch(() => []);
  return [];
}

function sampleFrames(startFrame: number, endFrame: number, count: number): number[] {
  if (endFrame <= startFrame) throw new ToolError("endFrame must be greater than startFrame");
  const span = endFrame - startFrame;
  return Array.from({ length: Math.min(count, span) }, (_, index) =>
    startFrame + Math.floor((span * (index + 0.5)) / Math.min(count, span))
  );
}

function trimCache<K, V>(cache: Map<K, V>, maxEntries: number): void {
  while (cache.size > maxEntries) {
    const first = cache.keys().next().value as K | undefined;
    if (first === undefined) return;
    cache.delete(first);
  }
}
