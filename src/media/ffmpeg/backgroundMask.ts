import fs from "node:fs/promises";
import type { Clip, Effect } from "../../core/types.js";
import { effectNumber, effectString } from "./filters.js";

export function manualBackgroundEffect(clip: Clip): Effect | undefined {
  const effect = (clip.effects ?? []).find((candidate) =>
    candidate.enabled !== false &&
    candidate.type.toLowerCase() === "background" &&
    effectString(candidate, "maskSource", "") === "manual" &&
    effectString(candidate, "mode", "blur") === "blur" &&
    parseManualMaskPoints(effectString(candidate, "manualPoints", "[]")).length >= 3
  );
  return effect;
}

interface ManualMaskPoint {
  x: number;
  y: number;
}

function parseManualMaskPoints(value: string): ManualMaskPoint[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((point): point is { x: number; y: number } =>
        typeof point === "object" &&
        point !== null &&
        Number.isFinite((point as { x?: unknown }).x) &&
        Number.isFinite((point as { y?: unknown }).y)
      )
      .map((point) => ({ x: clamp01(point.x), y: clamp01(point.y) }))
      .slice(0, 100);
  } catch {
    return [];
  }
}

export async function writeManualMaskPgm(
  filePath: string,
  width: number,
  height: number,
  effect: Effect,
  referenceMinDimension = Math.min(width, height)
): Promise<void> {
  const points = parseManualMaskPoints(effectString(effect, "manualPoints", "[]"));
  const expand = Math.max(0, effectNumber(effect, "manualExpand", 0.04)) * Math.min(width, height);
  const feather = Math.max(0, effectNumber(effect, "manualFeather", 20)) *
    (Math.min(width, height) / Math.max(1, referenceMinDimension));
  const inverted = ["true", "1", "yes"].includes(effectString(effect, "manualInverted", "false").toLowerCase());
  const pixels = Buffer.alloc(width * height);
  const scaled = points.map((point) => ({ x: point.x * width, y: point.y * height }));
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const px = x + 0.5;
      const py = y + 0.5;
      const inside = pointInPolygon(px, py, scaled);
      const distance = distanceToPolygon(px, py, scaled);
      const signedDistance = inside ? -distance : distance;
      const alpha = feather > 0
        ? Math.round(255 * clamp01(0.5 + (expand - signedDistance) / feather))
        : (inside || distance <= expand ? 255 : 0);
      pixels[y * width + x] = inverted ? 255 - alpha : alpha;
    }
  }
  await fs.writeFile(filePath, Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`, "ascii"), pixels]));
}

function pointInPolygon(x: number, y: number, points: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let index = 0, previous = points.length - 1; index < points.length; previous = index++) {
    const a = points[index];
    const b = points[previous];
    const intersects = ((a.y > y) !== (b.y > y)) &&
      (x < ((b.x - a.x) * (y - a.y)) / ((b.y - a.y) || Number.EPSILON) + a.x);
    if (intersects) inside = !inside;
  }
  return inside;
}

function distanceToPolygon(x: number, y: number, points: Array<{ x: number; y: number }>): number {
  let best = Number.POSITIVE_INFINITY;
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    best = Math.min(best, distanceToSegment(x, y, a, b));
  }
  return best;
}

function distanceToSegment(x: number, y: number, a: { x: number; y: number }, b: { x: number; y: number }): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2));
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  return Math.hypot(x - px, y - py);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
