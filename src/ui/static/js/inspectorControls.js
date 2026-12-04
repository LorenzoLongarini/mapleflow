import { tool } from "./api.js";
import { originalOpacityUi, originalTransformUi, transformUi } from "./clipGeometry.js";
import { clipMediaType, findClip, findClipLocation } from "./clips.js";
import { $ } from "./dom.js";
import { findBlurredFillForClip } from "./effects.js";
import { syncOpacityControls } from "./inspector.js";
import { log } from "./log.js";
import { schedulePreviewFrame } from "./preview.js";
import { syncPreviewAudio } from "./previewAudio.js";
import { renderRealtimeTimelinePreview } from "./previewStage.js";
import { selectedClipIds, selectionUnitClipIds } from "./selection.js";
import { snapStartFrame } from "./snapping.js";
import { state } from "./state.js";
import { setTimelineClipPreviewRect } from "./trim.js";
import { clamp } from "./util.js";

const inspectorSaveTimers = new Map();
let inspectorSaveQueue = Promise.resolve();

export function scheduleInspectorSave(key, task, delay = 220) {
  const previous = inspectorSaveTimers.get(key);
  if (previous) window.clearTimeout(previous);
  const timer = window.setTimeout(() => {
    inspectorSaveTimers.delete(key);
    inspectorSaveQueue = inspectorSaveQueue
      .then(() => task())
      .catch((error) => log(error.message));
  }, delay);
  inspectorSaveTimers.set(key, timer);
}

function inspectorTransformValue() {
  const fields = ["clip-x", "clip-y", "clip-w", "clip-h", "clip-rotation"].map((id) => $(id));
  if (fields.some((field) => field.value.trim() === "")) return null;
  const transform = {
    centerX: Number($("clip-x").value) / 100,
    centerY: Number($("clip-y").value) / 100,
    width: Number($("clip-w").value) / 100,
    height: Number($("clip-h").value) / 100,
    rotation: Number($("clip-rotation").value)
  };
  if (Object.values(transform).some((value) => !Number.isFinite(value)) || transform.width <= 0 || transform.height <= 0) {
    return null;
  }
  return transform;
}

function previewInspectorTransform() {
  const clip = findClip(state.selectedClip);
  const transform = inspectorTransformValue();
  if (!clip || !transform) return;
  clip.transform = { ...transformUi(clip), ...transform };
  state.previewTransformDrafts.set(clip.id, { ...clip.transform });
  if (state.currentFrame >= clip.startFrame && state.currentFrame < clip.startFrame + clip.durationFrames) {
    if (!renderRealtimeTimelinePreview(state.currentFrame)) schedulePreviewFrame(state.currentFrame, true);
  }
}

async function persistInspectorTransform() {
  const transform = inspectorTransformValue();
  const clipIds = selectedClipIds().filter((id) => clipMediaType(findClip(id)) !== "audio");
  if (!transform || clipIds.length === 0) return;
  try {
    await tool("set_clip_properties", { clipIds, transform });
  } finally {
    for (const clipId of clipIds) state.previewTransformDrafts.delete(clipId);
  }
}

function previewInspectorOpacity(value) {
  const clip = findClip(state.selectedClip);
  if (!clip) return;
  const opacity = clamp((Number(value) || 0) / 100, 0, 1);
  clip.opacity = opacity;
  syncOpacityControls(opacity);
  if (state.currentFrame >= clip.startFrame && state.currentFrame < clip.startFrame + clip.durationFrames) {
    if (!renderRealtimeTimelinePreview(state.currentFrame)) schedulePreviewFrame(state.currentFrame, true);
  }
}

async function persistInspectorOpacity() {
  const clipIds = selectedClipIds().filter((id) => clipMediaType(findClip(id)) !== "audio");
  if (!clipIds.length) return;
  await tool("set_clip_properties", { clipIds, opacity: clamp((Number($("clip-opacity").value) || 0) / 100, 0, 1) });
}

async function resetInspectorTransform() {
  const clip = findClip(state.selectedClip);
  if (!clip) return log("Select a visual clip first.");
  const transform = originalTransformUi(clip);
  const opacity = originalOpacityUi(clip);
  await tool("set_clip_properties", {
    clipIds: [clip.id],
    transform,
    opacity,
    crop: { left: 0, top: 0, right: 0, bottom: 0 }
  });
}

function fittedImageTransform(clip) {
  const media = state.media?.entries?.find((item) => item.id === clip?.mediaRef);
  const canvasWidth = Math.max(1, Number(state.timeline?.width) || 1920);
  const canvasHeight = Math.max(1, Number(state.timeline?.height) || 1080);
  const sourceWidth = Math.max(1, Number(media?.sourceWidth) || canvasWidth);
  const sourceHeight = Math.max(1, Number(media?.sourceHeight) || canvasHeight);
  const canvasAspect = canvasWidth / canvasHeight;
  const sourceAspect = sourceWidth / sourceHeight;
  const width = sourceAspect >= canvasAspect ? 1 : sourceAspect / canvasAspect;
  const height = sourceAspect >= canvasAspect ? canvasAspect / sourceAspect : 1;
  return {
    ...transformUi(clip),
    centerX: 0.5,
    centerY: 0.5,
    width: clamp(width, 0.01, 1),
    height: clamp(height, 0.01, 1),
    rotation: 0
  };
}

async function fitSelectedImageToFrame() {
  const clip = findClip(state.selectedClip);
  if (!clip || clipMediaType(clip) !== "image") return log("Select an image clip first.");
  await tool("set_clip_properties", { clipIds: [clip.id], transform: fittedImageTransform(clip) });
  log("Image centered and fitted inside the preview frame.");
}

async function resetInspectorPosition() {
  const clipIds = selectedClipIds().filter((id) => clipMediaType(findClip(id)) !== "audio");
  if (!clipIds.length) return log("Select a visual clip first.");
  await tool("set_clip_properties", { clipIds, opacity: 1 });
}

async function resetInspectorTextStyle() {
  const clip = findClip(state.selectedClip);
  if (!clip || clipMediaType(clip) !== "text") return log("Select a text clip first.");
  await tool("set_clip_properties", {
    clipIds: [clip.id],
    fontName: "Arial",
    fontSize: Math.max(32, Math.round((state.timeline?.height ?? 1080) / 22)),
    color: "#ffffff",
    alignment: "center"
  });
}

async function resetInspectorPlayback() {
  const clipIds = inspectorPropertyTargetIds();
  if (!clipIds.length) return log("Select a video or audio clip first.");
  await tool("set_clip_properties", { clipIds, speed: 1 });
  const volumeIds = clipIds.filter((id) => clipMediaType(findClip(id)) === "audio");
  await tool("set_clip_properties", { clipIds: volumeIds.length ? volumeIds : clipIds, volume: 1 });
}

async function resetInspectorTrim() {
  const clipIds = inspectorPropertyTargetIds();
  if (!clipIds.length) return log("Select a clip first.");
  await tool("set_clip_properties", { clipIds, trimStartFrame: 0, trimEndFrame: 0 });
}

async function resetInspectorBlur() {
  const clipIds = selectedClipIds().filter((id) => ["video", "image"].includes(clipMediaType(findClip(id))));
  if (!clipIds.length) return log("Select a video or image clip first.");
  const backdropIds = clipIds.flatMap((id) => {
    const loc = findClipLocation(id);
    const fill = loc ? findBlurredFillForClip(loc.clip, loc.trackIndex) : null;
    return fill ? [fill.clip.id] : [];
  });
  state.maskEditing = false;
  state.maskDraft = null;
  await tool("remove_effect", { clipIds, type: "blur" });
  await tool("remove_effect", { clipIds, type: "gaussian_blur" });
  await tool("remove_effect", { clipIds, type: "background" });
  if (backdropIds.length) await tool("remove_clips", { clipIds: backdropIds });
}

async function resetInspectorColor() {
  const clipIds = selectedClipIds().filter((id) => clipMediaType(findClip(id)) !== "audio");
  if (!clipIds.length) return log("Select a visual clip first.");
  await tool("apply_color", { clipIds, brightness: 0, contrast: 1, saturation: 1 });
}

function scheduleInspectorTransformSave() {
  const transform = inspectorTransformValue();
  const clipIds = selectedClipIds().filter((id) => clipMediaType(findClip(id)) !== "audio");
  if (!transform || !clipIds.length) return;
  scheduleInspectorSave("transform", async () => {
    try {
      await tool("set_clip_properties", { clipIds, transform });
    } finally {
      for (const clipId of clipIds) state.previewTransformDrafts.delete(clipId);
    }
  }, 220);
}

function scheduleInspectorOpacitySave() {
  const clipIds = selectedClipIds().filter((id) => clipMediaType(findClip(id)) !== "audio");
  const opacity = clamp((Number($("clip-opacity").value) || 0) / 100, 0, 1);
  if (clipIds.length) scheduleInspectorSave("opacity", () => tool("set_clip_properties", { clipIds, opacity }), 220);
}

function inspectorPropertyTargetIds() {
  return selectedClipIds();
}

function inspectorVolumeTargetIds() {
  const targetIds = inspectorPropertyTargetIds();
  const audioIds = targetIds.filter((id) => clipMediaType(findClip(id)) === "audio");
  return audioIds.length ? audioIds : targetIds;
}

export function initInspectorControls() {
  for (const id of ["clip-x", "clip-y", "clip-w", "clip-h", "clip-rotation"]) {
    $(id).addEventListener("input", () => {
      previewInspectorTransform();
      scheduleInspectorTransformSave();
    });
    $(id).addEventListener("change", () => persistInspectorTransform().catch((error) => log(error.message)));
  }
  $("clip-opacity-slider").addEventListener("input", () => {
    previewInspectorOpacity($("clip-opacity-slider").value);
    scheduleInspectorOpacitySave();
  });
  $("clip-opacity-slider").addEventListener("change", () => persistInspectorOpacity().catch((error) => log(error.message)));
  $("clip-opacity").addEventListener("input", () => {
    previewInspectorOpacity($("clip-opacity").value);
    scheduleInspectorOpacitySave();
  });
  $("clip-opacity").addEventListener("change", () => persistInspectorOpacity().catch((error) => log(error.message)));
  $("reset-transform").onclick = () => resetInspectorTransform().catch((error) => log(error.message));

  $("fit-image-frame").onclick = () => fitSelectedImageToFrame().catch((error) => log(error.message));
  $("reset-position").onclick = () => resetInspectorPosition().catch((error) => log(error.message));
  $("reset-text-style").onclick = () => resetInspectorTextStyle().catch((error) => log(error.message));
  $("reset-playback").onclick = () => resetInspectorPlayback().catch((error) => log(error.message));
  $("reset-trim").onclick = () => resetInspectorTrim().catch((error) => log(error.message));
  $("reset-blur").onclick = () => resetInspectorBlur().catch((error) => log(error.message));
  $("reset-color").onclick = () => resetInspectorColor().catch((error) => log(error.message));

  $("clip-start").addEventListener("input", () => {
    const clipId = state.selectedClip;
    const loc = findClipLocation(clipId);
    const requested = Math.max(0, Math.round(Number($("clip-start").value) || 0));
    if (!loc || inspectorPropertyTargetIds().length !== selectionUnitClipIds(clipId).size) return;
    setTimelineClipPreviewRect(clipId, requested, loc.clip.durationFrames);
    scheduleInspectorSave("clip-start", async () => {
      const current = findClipLocation(clipId);
      if (!current) return;
      const toFrame = snapStartFrame(requested, current.clip.durationFrames, current.trackIndex, clipId);
      await tool("move_clips", { moves: [{ clipId, toFrame }] });
    });
  });

  $("clip-duration").addEventListener("input", () => {
    const durationFrames = Math.max(1, Math.round(Number($("clip-duration").value) || 1));
    const clipIds = inspectorPropertyTargetIds();
    for (const clipId of clipIds) {
      const clip = findClip(clipId);
      if (!clip) continue;
      clip.durationFrames = durationFrames;
      setTimelineClipPreviewRect(clipId, clip.startFrame, durationFrames);
    }
    if (clipIds.length) scheduleInspectorSave("clip-duration", () => tool("set_clip_properties", { clipIds, durationFrames }));
  });

  for (const [id, property] of [["clip-trim-start", "trimStartFrame"], ["clip-trim-end", "trimEndFrame"]]) {
    $(id).addEventListener("input", () => {
      const value = Math.max(0, Math.round(Number($(id).value) || 0));
      const clipIds = inspectorPropertyTargetIds();
      for (const clipId of clipIds) {
        const clip = findClip(clipId);
        if (clip) clip[property] = value;
      }
      if (clipIds.length) scheduleInspectorSave(property, () => tool("set_clip_properties", { clipIds, [property]: value }));
    });
  }

  $("clip-speed").addEventListener("input", () => {
    const speed = Math.max(0.05, Number($("clip-speed").value) || 1);
    const clipIds = inspectorPropertyTargetIds();
    for (const clipId of clipIds) {
      const clip = findClip(clipId);
      if (clip) clip.speed = speed;
    }
    syncPreviewAudio(state.currentFrame);
    if (clipIds.length) scheduleInspectorSave("clip-speed", () => tool("set_clip_properties", { clipIds, speed }));
  });

  $("clip-volume").addEventListener("input", () => {
    const volume = clamp((Number($("clip-volume").value) || 0) / 100, 0, 8);
    const clipIds = inspectorVolumeTargetIds();
    for (const clipId of clipIds) {
      const clip = findClip(clipId);
      if (clip) clip.volume = volume;
    }
    syncPreviewAudio(state.currentFrame);
    if (clipIds.length) scheduleInspectorSave("clip-volume", () => tool("set_clip_properties", { clipIds, volume }), 180);
  });
}
