import path from "node:path";
import type { Clip, Crop, Effect, Timeline } from "../../core/types.js";
import { transformAt } from "../../core/timeline.js";
import { inspectMediaFile } from "../ffprobe.js";
import { round } from "./run.js";

export function renderBox(timeline: Timeline, clip: Clip, frame: number): { x: number; y: number; width: number; height: number } {
  const transform = transformAt(clip, frame);
  const normalized = Math.abs(transform.centerX) <= 4 && Math.abs(transform.centerY) <= 4 && transform.width <= 4 && transform.height <= 4;
  const width = normalized ? transform.width * timeline.width : transform.width;
  const height = normalized ? transform.height * timeline.height : transform.height;
  const centerX = normalized ? transform.centerX * timeline.width : transform.centerX;
  const centerY = normalized ? transform.centerY * timeline.height : transform.centerY;
  return {
    x: Math.round(centerX - width / 2),
    y: Math.round(centerY - height / 2),
    width: Math.max(2, Math.round(width)),
    height: Math.max(2, Math.round(height))
  };
}

export function visualCropFilter(crop: Crop, width: number, height: number): string {
  const left = Math.max(0, Math.min(0.98, crop.left));
  const right = Math.max(0, Math.min(0.98 - left, crop.right));
  const top = Math.max(0, Math.min(0.98, crop.top));
  const bottom = Math.max(0, Math.min(0.98 - top, crop.bottom));
  if (!left && !right && !top && !bottom) return "";
  const x = Math.min(width - 2, Math.max(0, Math.round(width * left)));
  const y = Math.min(height - 2, Math.max(0, Math.round(height * top)));
  const visibleWidth = Math.max(2, width - x - Math.max(0, Math.round(width * right)));
  const visibleHeight = Math.max(2, height - y - Math.max(0, Math.round(height * bottom)));
  // Restore the original canvas after cropping so a side handle hides pixels
  // without scaling the remaining content. Only the corner handle changes W/H.
  return `crop=${visibleWidth}:${visibleHeight}:${x}:${y},pad=${width}:${height}:${x}:${y}:color=black@0,`;
}

/**
 * Chroma-subsampled inputs can make FFmpeg round a scaled dimension up to the
 * next even pixel (for example 555 -> 556). Keeping the scaled result divisible
 * by two makes it round down instead, so the following pad can never receive
 * an input larger than its requested box.
 */
export function scaleToFitFilter(width: number, height: number): string {
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
}

export function visualEffectsFilter(clip: Clip): string {
  const filters: string[] = [];
  for (const effect of clip.effects ?? []) {
    if (effect.enabled === false) continue;
    const type = effect.type.toLowerCase();
    if (type === "color" || type.startsWith("color")) {
      filters.push(
        `eq=brightness=${round(effectNumber(effect, "brightness", 0))}` +
        `:contrast=${round(Math.max(0, effectNumber(effect, "contrast", 1)))}` +
        `:saturation=${round(Math.max(0, effectNumber(effect, "saturation", effectNumber(effect, "saturate", 1))))}`
      );
    }
    if (type === "blur" || type === "gaussian_blur") {
      filters.push(`boxblur=${round(Math.max(0, effectNumber(effect, "radius", 2)))}:1`);
    }
  }
  return filters.length ? `${filters.join(",")},` : "";
}

export function effectNumber(effect: Effect, name: string, fallback: number): number {
  const raw = effect.params[name];
  if (!raw) return fallback;
  if (typeof raw.value === "number") return raw.value;
  if (typeof raw.string === "string") {
    const parsed = Number(raw.string);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function effectString(effect: Effect, name: string, fallback: string): string {
  const raw = effect.params[name];
  if (!raw) return fallback;
  if (typeof raw.string === "string") return raw.string;
  if (typeof raw.value === "number") return String(raw.value);
  return fallback;
}

export function timelineBackgroundColor(timeline: Timeline): string {
  const hex = (timeline.backgroundColor ?? "#000000").trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(hex) ? `0x${hex}` : "black";
}

/** True when a lottie asset resolves to a pre-rendered video proxy. */
export function isVideoProxyPath(filePath: string): boolean {
  return /\.(mov|mp4|m4v|webm)$/i.test(filePath);
}

const alphaDecoderArgsCache = new Map<string, Promise<string[]>>();

/**
 * FFmpeg's native VP9 decoder exposes alpha WebM files as opaque yuv420p.
 * libvpx reads the auxiliary alpha plane and returns yuva420p, matching the
 * transparency Chromium displays in the editor preview.
 */
export async function alphaPreservingDecoderArgs(filePath: string): Promise<string[]> {
  if (path.extname(filePath).toLowerCase() !== ".webm") return [];
  let pending = alphaDecoderArgsCache.get(filePath);
  if (!pending) {
    pending = inspectMediaFile(filePath, "video").then((metadata) => {
      if (!metadata.hasAlpha) return [];
      if (metadata.videoCodec === "vp9") return ["-c:v", "libvpx-vp9"];
      if (metadata.videoCodec === "vp8") return ["-c:v", "libvpx"];
      return [];
    });
    alphaDecoderArgsCache.set(filePath, pending);
  }
  return [...await pending];
}

/**
 * Rotation of a finished layer about its centre, the way the editor preview
 * rotates a clip's box. The rotated layer is larger than the box, so the
 * caller overlays it `offsetX`/`offsetY` pixels up and left of the box corner.
 * Rotating the source before fitting it into the box, as the export once did,
 * shrank the picture instead.
 */
export function layerRotation(
  width: number,
  height: number,
  degrees: number
): { filter: string; offsetX: number; offsetY: number } {
  if (Math.abs(degrees) <= 0.001) return { filter: "", offsetX: 0, offsetY: 0 };
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  // Grown by a whole number of pixel pairs so the centre does not move.
  const grow = (rotated: number, original: number) => original + 2 * Math.ceil(Math.max(0, rotated - original) / 2);
  const outWidth = grow(width * cos + height * sin, width);
  const outHeight = grow(width * sin + height * cos, height);
  return {
    filter: `rotate=${round(radians)}:ow=${outWidth}:oh=${outHeight}:c=black@0,`,
    offsetX: (outWidth - width) / 2,
    offsetY: (outHeight - height) / 2
  };
}

/**
 * Where a looping source should start so that it carries on from the previous
 * loop instead of restarting: its position within one loop.
 */
export function loopPhaseSeconds(sourceSeconds: number, loopSeconds: number | undefined): number {
  if (!loopSeconds || !Number.isFinite(loopSeconds) || loopSeconds <= 0) return 0;
  return round(sourceSeconds % loopSeconds);
}

/**
 * A lavfi source for an empty, fully transparent picture. The pixel format has
 * to be asked for inside the source: on its own `color` hands FFmpeg frames
 * without an alpha plane, and whatever is drawn on them then covers everything
 * underneath with opaque black.
 */
export function transparentCanvasSource(width: number, height: number, timing: string): string {
  return `color=c=black@0.0:s=${width}x${height}:${timing},format=rgba`;
}
