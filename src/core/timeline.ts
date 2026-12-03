import type { AnimPair, Clip, Crop, KeyframeTrack, Timeline, Track, Transform } from "./types.js";
import { createCrop, createTransform } from "./types.js";

export interface FrameRange {
  start: number;
  end: number;
}

export interface ClipShift {
  clipId: string;
  newStartFrame: number;
}

export type OverwriteAction =
  | { type: "remove"; clipId: string }
  | { type: "trimEnd"; clipId: string; newDuration: number }
  | { type: "trimStart"; clipId: string; newStartFrame: number; newTrimStart: number; newDuration: number }
  | {
      type: "split";
      clipId: string;
      leftDuration: number;
      rightId: string;
      rightStartFrame: number;
      rightTrimStart: number;
      rightDuration: number;
    };

export function clipEndFrame(clip: Pick<Clip, "startFrame" | "durationFrames">): number {
  return clip.startFrame + clip.durationFrames;
}

function trackEndFrame(track: Pick<Track, "clips">): number {
  return track.clips.reduce((maxFrame, clip) => Math.max(maxFrame, clipEndFrame(clip)), 0);
}

export function timelineTotalFrames(timeline: Pick<Timeline, "tracks">): number {
  return timeline.tracks.reduce((maxFrame, track) => Math.max(maxFrame, trackEndFrame(track)), 0);
}

export function containsTimelineFrame(clip: Clip, frame: number): boolean {
  return frame >= clip.startFrame && frame < clipEndFrame(clip);
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

export function fadeMultiplier(clip: Clip, frame: number): number {
  const rel = frame - clip.startFrame;
  // Frames outside the clip range are only sampled when the clip is held
  // under a butt-cut crossfade (forward under the next clip's fade-in, or
  // backward under the previous clip's fade-out); without its own fade on
  // that side it stays fully visible there.
  if (rel < 0 && clip.fadeInFrames > 0) return 0;
  if (rel > clip.durationFrames && clip.fadeOutFrames > 0) return 0;

  const inMul = (() => {
    if (clip.fadeInFrames <= 0) return 1;
    const t = Math.min(1, rel / clip.fadeInFrames);
    return clip.fadeInInterpolation === "smooth" ? smoothstep(t) : t;
  })();

  const outMul = (() => {
    if (clip.fadeOutFrames <= 0) return 1;
    const t = Math.min(1, (clip.durationFrames - rel) / clip.fadeOutFrames);
    return clip.fadeOutInterpolation === "smooth" ? smoothstep(t) : t;
  })();

  return Math.min(inMul, outMul);
}

export function opacityAt(clip: Clip, frame: number): number {
  const base = rawOpacityAt(clip, frame);
  if (clip.mediaType === "audio" || (clip.fadeInFrames <= 0 && clip.fadeOutFrames <= 0)) return base;
  return base * fadeMultiplier(clip, frame);
}

export function rawOpacityAt(clip: Clip, frame: number): number {
  return sampleNumberTrack(clip.opacityTrack, frame - clip.startFrame, clip.opacity);
}

function topLeftAt(clip: Clip, frame: number): { x: number; y: number } {
  if (clip.positionTrack?.keyframes.length) {
    const p = sampleAnimPairTrack(clip.positionTrack, frame - clip.startFrame, { a: 0, b: 0 });
    return { x: p.a, y: p.b };
  }
  const size = sizeAt(clip, frame);
  return {
    x: clip.transform.centerX - size.width / 2,
    y: clip.transform.centerY - size.height / 2
  };
}

function sizeAt(clip: Clip, frame: number): { width: number; height: number } {
  const fallback = { a: clip.transform.width, b: clip.transform.height };
  const sampled = sampleAnimPairTrack(clip.scaleTrack, frame - clip.startFrame, fallback);
  return { width: sampled.a, height: sampled.b };
}

function rotationAt(clip: Clip, frame: number): number {
  return sampleNumberTrack(clip.rotationTrack, frame - clip.startFrame, clip.transform.rotation);
}

export function transformAt(clip: Clip, frame: number): Transform {
  const topLeft = topLeftAt(clip, frame);
  const size = sizeAt(clip, frame);
  return createTransform({
    centerX: topLeft.x + size.width / 2,
    centerY: topLeft.y + size.height / 2,
    width: size.width,
    height: size.height,
    rotation: rotationAt(clip, frame),
    flipHorizontal: clip.transform.flipHorizontal,
    flipVertical: clip.transform.flipVertical
  });
}

export function cropAt(clip: Clip, frame: number): Crop {
  return sampleCropTrack(clip.cropTrack, frame - clip.startFrame, clip.crop);
}

export function sampleNumberTrack(track: KeyframeTrack<number> | undefined, frame: number, fallback: number): number {
  return sampleTrack(track, frame, fallback, (a, b, t) => a + (b - a) * t);
}

export function sampleAnimPairTrack(track: KeyframeTrack<AnimPair> | undefined, frame: number, fallback: AnimPair): AnimPair {
  return sampleTrack(track, frame, fallback, (a, b, t) => ({
    a: a.a + (b.a - a.a) * t,
    b: a.b + (b.b - a.b) * t
  }));
}

export function sampleCropTrack(track: KeyframeTrack<Crop> | undefined, frame: number, fallback: Crop): Crop {
  return sampleTrack(track, frame, fallback, (a, b, t) =>
    createCrop({
      left: a.left + (b.left - a.left) * t,
      top: a.top + (b.top - a.top) * t,
      right: a.right + (b.right - a.right) * t,
      bottom: a.bottom + (b.bottom - a.bottom) * t
    })
  );
}

export function computeRippleShiftsForRanges(clips: Clip[], removedRanges: FrameRange[]): ClipShift[] {
  const merged = mergeRanges(removedRanges);
  if (merged.length === 0) return [];

  return [...clips]
    .sort((a, b) => a.startFrame - b.startFrame)
    .flatMap((clip) => {
      const shift = merged
        .filter((range) => range.end <= clip.startFrame)
        .reduce((total, range) => total + (range.end - range.start), 0);
      return shift > 0 ? [{ clipId: clip.id, newStartFrame: clip.startFrame - shift }] : [];
    });
}

export function computeRipplePush(
  clips: Clip[],
  insertFrame: number,
  pushAmount: number,
  excludeIds: Set<string> = new Set()
): ClipShift[] {
  return clips
    .filter((clip) => !excludeIds.has(clip.id) && clip.startFrame >= insertFrame)
    .map((clip) => ({ clipId: clip.id, newStartFrame: clip.startFrame + pushAmount }));
}

export function mergeRanges(ranges: FrameRange[]): FrameRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: FrameRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export function computeOverwrite(clips: Clip[], regionStart: number, regionEnd: number): OverwriteAction[] {
  if (regionEnd <= regionStart) return [];
  const actions: OverwriteAction[] = [];

  for (const clip of clips) {
    const clipStart = clip.startFrame;
    const clipEnd = clipEndFrame(clip);
    if (clipEnd <= regionStart || clipStart >= regionEnd) continue;

    if (clipStart >= regionStart && clipEnd <= regionEnd) {
      actions.push({ type: "remove", clipId: clip.id });
    } else if (clipStart < regionStart && clipEnd > regionEnd) {
      actions.push({
        type: "split",
        clipId: clip.id,
        leftDuration: regionStart - clipStart,
        rightId: crypto.randomUUID(),
        rightStartFrame: regionEnd,
        rightTrimStart: clip.trimStartFrame + Math.round((regionEnd - clipStart) * clip.speed),
        rightDuration: clipEnd - regionEnd
      });
    } else if (clipStart < regionStart) {
      actions.push({
        type: "trimEnd",
        clipId: clip.id,
        newDuration: regionStart - clipStart
      });
    } else {
      const trimAmount = regionEnd - clipStart;
      actions.push({
        type: "trimStart",
        clipId: clip.id,
        newStartFrame: regionEnd,
        newTrimStart: clip.trimStartFrame + Math.round(trimAmount * clip.speed),
        newDuration: clipEnd - regionEnd
      });
    }
  }

  return actions;
}

function sampleTrack<T>(
  track: KeyframeTrack<T> | undefined,
  frame: number,
  fallback: T,
  interpolate: (a: T, b: T, t: number) => T
): T {
  const keyframes = track?.keyframes ?? [];
  if (keyframes.length === 0) return fallback;
  if (keyframes.length === 1) return keyframes[0].value;
  if (frame <= keyframes[0].frame) return keyframes[0].value;
  if (frame >= keyframes[keyframes.length - 1].frame) return keyframes[keyframes.length - 1].value;

  const bIndex = keyframes.findIndex((kf) => kf.frame > frame);
  if (bIndex <= 0) return keyframes[keyframes.length - 1].value;

  const a = keyframes[bIndex - 1];
  const b = keyframes[bIndex];
  const raw = (frame - a.frame) / (b.frame - a.frame);
  switch (a.interpolationOut) {
    case "hold":
      return a.value;
    case "linear":
      return interpolate(a.value, b.value, raw);
    case "smooth":
      return interpolate(a.value, b.value, smoothstep(raw));
  }
}
