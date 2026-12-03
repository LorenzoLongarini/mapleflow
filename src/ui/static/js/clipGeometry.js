import { state } from "./state.js";
import { clamp } from "./util.js";

export function renderBoxUi(clip, frame) {
  const transform = transformAtUi(clip, frame);
  const normalized = Math.abs(transform.centerX) <= 4 && Math.abs(transform.centerY) <= 4 && transform.width <= 4 && transform.height <= 4;
  const width = normalized ? transform.width * state.timeline.width : transform.width;
  const height = normalized ? transform.height * state.timeline.height : transform.height;
  const centerX = normalized ? transform.centerX * state.timeline.width : transform.centerX;
  const centerY = normalized ? transform.centerY * state.timeline.height : transform.centerY;
  return {
    x: Math.round(centerX - width / 2),
    y: Math.round(centerY - height / 2),
    width: Math.max(2, Math.round(width)),
    height: Math.max(2, Math.round(height))
  };
}

export function transformAtUi(clip, frame) {
  const base = transformUi(clip);
  const relFrame = frame - clip.startFrame;
  const size = samplePairKeyframes(clip.keyframes?.scale, relFrame, { a: base.width, b: base.height });
  const fallbackTopLeft = { a: base.centerX - size.a / 2, b: base.centerY - size.b / 2 };
  const topLeft = samplePairKeyframes(clip.keyframes?.position, relFrame, fallbackTopLeft);
  return {
    centerX: topLeft.a + size.a / 2,
    centerY: topLeft.b + size.b / 2,
    width: size.a,
    height: size.b,
    rotation: sampleNumberKeyframes(clip.keyframes?.rotation, relFrame, base.rotation),
    flipHorizontal: base.flipHorizontal,
    flipVertical: base.flipVertical
  };
}

export function opacityAtUi(clip, frame) {
  const base = sampleNumberKeyframes(clip.keyframes?.opacity, frame - clip.startFrame, clip.opacity ?? 1);
  return clamp(base * fadeMultiplierUi(clip, frame), 0, 1);
}

export function fadeMultiplierUi(clip, frame) {
  const rel = frame - clip.startFrame;
  const fadeIn = clip.fadeInFrames ?? 0;
  const fadeOut = clip.fadeOutFrames ?? 0;
  // Frames outside the clip range are only sampled while the clip is held
  // under a butt-cut crossfade (either side); without its own fade on that
  // side it stays fully visible there.
  if (rel < 0 && fadeIn > 0) return 0;
  if (rel > clip.durationFrames && fadeOut > 0) return 0;
  const inMul = fadeIn <= 0 ? 1 : fadeEaseUi(Math.min(1, rel / fadeIn), clip.fadeInInterpolation);
  const outMul = fadeOut <= 0 ? 1 : fadeEaseUi(Math.min(1, (clip.durationFrames - rel) / fadeOut), clip.fadeOutInterpolation);
  return Math.min(inMul, outMul);
}

function fadeEaseUi(t, interpolation) {
  return interpolation === "smooth" ? t * t * (3 - 2 * t) : t;
}

export function cropAtUi(clip, frame) {
  const draft = state.previewCropDrafts.get(clip.id);
  if (draft) return { ...draft };
  return sampleCropKeyframes(clip.keyframes?.crop, frame - clip.startFrame, cropUi(clip));
}

export function sourceSecondsForClip(clip, frame) {
  return Math.max(0, ((clip.trimStartFrame ?? 0) + (frame - clip.startFrame) * (clip.speed ?? 1)) / state.timeline.fps);
}

export function sampleNumberKeyframes(rows, frame, fallback) {
  if (!Array.isArray(rows) || rows.length === 0) return fallback;
  const sorted = [...rows].sort((a, b) => Number(a[0]) - Number(b[0]));
  if (frame <= Number(sorted[0][0])) return Number(sorted[0][1]);
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const af = Number(a[0]);
    const bf = Number(b[0]);
    if (frame < af || frame > bf) continue;
    const tRaw = bf === af ? 0 : (frame - af) / (bf - af);
    const t = a[2] === "hold" ? 0 : a[2] === "linear" ? tRaw : fadeEaseUi(tRaw, "smooth");
    return Number(a[1]) + (Number(b[1]) - Number(a[1])) * t;
  }
  return Number(sorted.at(-1)[1]);
}

function samplePairKeyframes(rows, frame, fallback) {
  if (!Array.isArray(rows) || rows.length === 0) return fallback;
  const sorted = [...rows].sort((a, b) => Number(a[0]) - Number(b[0]));
  if (frame <= Number(sorted[0][0])) return { a: Number(sorted[0][1]), b: Number(sorted[0][2]) };
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    const af = Number(a[0]);
    const bf = Number(b[0]);
    if (frame < af || frame > bf) continue;
    const tRaw = bf === af ? 0 : (frame - af) / (bf - af);
    const t = a[3] === "hold" ? 0 : a[3] === "linear" ? tRaw : fadeEaseUi(tRaw, "smooth");
    return {
      a: Number(a[1]) + (Number(b[1]) - Number(a[1])) * t,
      b: Number(a[2]) + (Number(b[2]) - Number(a[2])) * t
    };
  }
  return { a: Number(sorted.at(-1)[1]), b: Number(sorted.at(-1)[2]) };
}

function sampleCropKeyframes(rows, frame, fallback) {
  if (!Array.isArray(rows) || rows.length === 0) return fallback;
  const top = sampleNumberKeyframes(rows.map((row) => [row[0], row[1], row[5]]), frame, fallback.top);
  const right = sampleNumberKeyframes(rows.map((row) => [row[0], row[2], row[5]]), frame, fallback.right);
  const bottom = sampleNumberKeyframes(rows.map((row) => [row[0], row[3], row[5]]), frame, fallback.bottom);
  const left = sampleNumberKeyframes(rows.map((row) => [row[0], row[4], row[5]]), frame, fallback.left);
  return { top, right, bottom, left };
}

export function transformUi(clip) {
  const draft = state.previewTransformDrafts.get(clip.id);
  if (draft) return { ...draft };
  const t = clip.transform ?? {};
  return {
    centerX: Number(t.centerX ?? 0.5),
    centerY: Number(t.centerY ?? 0.5),
    width: Number(t.width ?? 1),
    height: Number(t.height ?? 1),
    rotation: Number(t.rotation ?? 0),
    flipHorizontal: Boolean(t.flipHorizontal),
    flipVertical: Boolean(t.flipVertical)
  };
}

export function cropUi(clip) {
  const c = clip.crop ?? {};
  return {
    left: Number(c.left ?? 0),
    top: Number(c.top ?? 0),
    right: Number(c.right ?? 0),
    bottom: Number(c.bottom ?? 0)
  };
}

export function originalTransformUi(clip) {
  return transformUi({ transform: clip?.initialTransform ?? clip?.transform });
}

export function originalOpacityUi(clip) {
  return clamp(Number(clip?.initialOpacity ?? clip?.opacity ?? 1), 0, 1);
}
