import { tool } from "./api.js";
import { allTimelineClipLocations, clipMediaType, findClip, findClipLocation } from "./clips.js";
import { $ } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { scheduleInspectorSave } from "./inspectorControls.js";
import { log } from "./log.js";
import { visibleVisualClipsAt } from "./previewStage.js";
import { selectedClipIds } from "./selection.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { trackRangeIsFree } from "./tracks.js";
import { clamp } from "./util.js";

export function renderEffectToggles(clip, type) {
  $("apply-blur").textContent = clip && hasBlurEffect(clip) ? "Remove Clip Blur" : "Blur Whole Clip";
  const loc = clip ? findClipLocation(clip.id) : null;
  const fill = clip && type === "video" && loc ? findBlurredFillForClip(clip, loc.trackIndex) : null;
  $("background-blur").textContent = fill ? "Remove Blurred Backdrop" : "Add Blurred Backdrop";
  $("background-blur").hidden = Boolean(clip) && type !== "video";
  $("manual-mask-blur").hidden = Boolean(clip) && type !== "video";
  const blur = effectByType(clip, "blur") ?? effectByType(clip, "gaussian_blur");
  $("effect-blur-radius").value = effectParamNumber(blur, "radius", 14);
  const color = effectByType(clip, "color");
  $("effect-brightness").value = Math.round(effectParamNumber(color, "brightness", 0) * 100);
  $("effect-contrast").value = Math.round(effectParamNumber(color, "contrast", 1) * 100);
  $("effect-saturation").value = Math.round(effectParamNumber(color, "saturation", 1) * 100);
}

export function cssFilterForEffects(clip) {
  const filters = [];
  for (const effect of clip.effects ?? []) {
    if (effect.enabled === false) continue;
    const type = String(effect.type ?? "").toLowerCase();
    if (type === "blur" || type === "gaussian_blur") {
      filters.push(`blur(${Math.max(0, effectParamNumber(effect, "radius", 2))}px)`);
    }
    if (type === "color" || type.startsWith("color")) {
      const brightness = 1 + effectParamNumber(effect, "brightness", 0);
      const contrast = effectParamNumber(effect, "contrast", 1);
      const saturation = effectParamNumber(effect, "saturation", effectParamNumber(effect, "saturate", 1));
      filters.push(`brightness(${Math.max(0, brightness)})`, `contrast(${Math.max(0, contrast)})`, `saturate(${Math.max(0, saturation)})`);
    }
  }
  return filters.join(" ") || "none";
}

export function effectParamNumber(effect, name, fallback) {
  const raw = effect?.params?.[name];
  if (typeof raw === "number") return raw;
  if (raw && typeof raw.value === "number") return raw.value;
  const parsed = Number(raw?.string ?? raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function effectParamString(effect, name, fallback = "") {
  const raw = effect?.params?.[name];
  if (typeof raw === "string") return raw;
  if (raw && typeof raw.string === "string") return raw.string;
  if (raw && typeof raw.value === "number") return String(raw.value);
  return fallback;
}

export function effectByType(clip, type) {
  return (clip?.effects ?? []).find((effect) => String(effect.type ?? "").toLowerCase() === type.toLowerCase() && effect.enabled !== false) ?? null;
}

function hasBlurEffect(clip) {
  return (clip?.effects ?? []).some((effect) => {
    const type = String(effect.type ?? "").toLowerCase();
    return effect.enabled !== false && (type === "blur" || type === "gaussian_blur");
  });
}

export function findBlurredFillForClip(clip, sourceTrackIndex) {
  if (!clip || !state.timeline) return null;
  for (const [trackIndex, track] of state.timeline.tracks.entries()) {
    if (trackIndex <= sourceTrackIndex || track.type !== "video") continue;
    const match = (track.clips ?? []).find((candidate) =>
      candidate.generatedRole === "blurred-fill" && candidate.sourceClipId === clip.id
    ) ?? (track.clips ?? []).find((candidate) =>
      candidate.mediaRef === clip.mediaRef &&
      candidate.startFrame === clip.startFrame &&
      candidate.durationFrames === clip.durationFrames &&
      candidate.id !== clip.id &&
      hasBlurEffect(candidate)
    );
    if (match) return { trackIndex, clip: match };
  }
  return null;
}

function backgroundFillTransform(media) {
  const timelineAspect = Number(state.timeline?.width ?? 1920) / Number(state.timeline?.height ?? 1080);
  const mediaAspect = media?.sourceWidth && media?.sourceHeight
    ? Number(media.sourceWidth) / Number(media.sourceHeight)
    : timelineAspect;
  let width = 1;
  let height = 1;
  if (Number.isFinite(mediaAspect) && mediaAspect > 0 && Number.isFinite(timelineAspect) && timelineAspect > 0) {
    if (mediaAspect > timelineAspect) width = mediaAspect / timelineAspect;
    if (mediaAspect < timelineAspect) height = timelineAspect / mediaAspect;
  }
  return {
    centerX: 0.5,
    centerY: 0.5,
    width: clamp(width, 1, 4),
    height: clamp(height, 1, 4),
    rotation: 0,
    flipHorizontal: false,
    flipVertical: false
  };
}

export function selectedVideoLocationForEffect() {
  const selected = findClipLocation(state.selectedClip);
  if (selected && clipMediaType(selected.clip) === "video") return selected;
  const atPlayhead = visibleVisualClipsAt(state.currentFrame).find(({ clip }) => clipMediaType(clip) === "video");
  const fallback = atPlayhead ?? allTimelineClipLocations().find(({ clip }) => clipMediaType(clip) === "video");
  if (!fallback) return null;
  state.selectedClip = fallback.clip.id;
  state.selectedClips = new Set([fallback.clip.id]);
  state.selectedMedia = null;
  renderTimeline();
  renderSelection();
  return findClipLocation(fallback.clip.id);
}

/** A selection includes the linked audio clip, which has no picture to affect. */
export function selectedVisualClipIds() {
  return selectedClipIds().filter((id) => clipMediaType(findClip(id)) !== "audio");
}

async function toggleBlurFromUi() {
  const clipIds = selectedVisualClipIds();
  if (clipIds.length === 0) return log("Select a clip first.");
  const clip = findClip(clipIds[0]);
  if (clip && hasBlurEffect(clip)) {
    await tool("remove_effect", { clipIds, type: "blur" });
    return;
  }
  await tool("apply_effect", {
    clipIds,
    type: "blur",
    params: { radius: Number($("effect-blur-radius").value) || 8 }
  });
}

async function toggleBlurredFillFromUi() {
  const loc = selectedVideoLocationForEffect();
  if (!loc || clipMediaType(loc.clip) !== "video") return log("Select a video clip first.");
  const existing = findBlurredFillForClip(loc.clip, loc.trackIndex);
  if (existing) {
    await tool("remove_clips", { clipIds: [existing.clip.id] });
    state.selectedClip = loc.clip.id;
    state.selectedClips = new Set([loc.clip.id]);
    return;
  }
  await addBackgroundBlurFromUi();
}

export function upsertLocalEffect(clip, type, params) {
  const effects = [...(clip.effects ?? [])];
  const index = effects.findIndex((effect) => String(effect.type ?? "").toLowerCase() === type.toLowerCase());
  const existing = index >= 0 ? effects[index] : null;
  const next = {
    id: existing?.id ?? crypto.randomUUID?.() ?? `${type}-${Date.now()}`,
    type,
    enabled: true,
    params
  };
  if (index >= 0) effects[index] = next;
  else effects.push(next);
  clip.effects = effects;
}

async function addBackgroundBlurFromUi() {
  let loc = selectedVideoLocationForEffect();
  if (!loc || clipMediaType(loc.clip) !== "video") return log("Select a video clip first.");
  if (state.timeline.tracks[loc.trackIndex]?.hidden) {
    await tool("set_track_properties", { trackIndex: loc.trackIndex, hidden: false });
    loc = findClipLocation(state.selectedClip);
    if (!loc || clipMediaType(loc.clip) !== "video") return log("Selected clip is no longer available.");
  }
  let targetTrackIndex = state.timeline.tracks.findIndex((track, index) =>
    index > loc.trackIndex && track.type === "video" && trackRangeIsFree(index, loc.clip.startFrame, loc.clip.durationFrames)
  );
  if (targetTrackIndex < 0) {
    targetTrackIndex = loc.trackIndex + 1;
    await tool("add_tracks", { entries: [{ type: "video", index: targetTrackIndex }] });
  }
  const clip = loc.clip;
  const media = state.media?.entries.find((item) => item.id === clip.mediaRef);
  const existing = findBlurredFillForClip(clip, loc.trackIndex);
  if (existing) {
    await tool("set_clip_properties", {
      clipIds: [existing.clip.id],
      durationFrames: clip.durationFrames,
      trimStartFrame: clip.trimStartFrame ?? 0,
      trimEndFrame: clip.trimEndFrame ?? 0,
      transform: backgroundFillTransform(media)
    });
    await tool("move_clips", { moves: [{ clipId: existing.clip.id, toTrack: existing.trackIndex, toFrame: clip.startFrame }] });
    await tool("apply_effect", {
      clipIds: [existing.clip.id],
      type: "blur",
      params: { radius: Number($("effect-blur-radius").value) || 18 }
    });
    state.selectedClip = clip.id;
    state.selectedClips = new Set([clip.id]);
    renderTimeline();
    renderSelection();
    return;
  }
  const added = await tool("add_clips", {
    entries: [{
      mediaRef: clip.mediaRef,
      trackIndex: targetTrackIndex,
      startFrame: clip.startFrame,
      durationFrames: clip.durationFrames,
      trimStartFrame: clip.trimStartFrame ?? 0,
      trimEndFrame: clip.trimEndFrame ?? 0,
      includeLinkedAudio: false,
      transform: backgroundFillTransform(media),
      generatedRole: "blurred-fill",
      sourceClipId: clip.id
    }]
  });
  const addedIds = Array.isArray(added.addedClipIds) ? added.addedClipIds : [];
  const videoIds = addedIds.filter((id) => clipMediaType(findClip(id) ?? {}) === "video");
  const audioIds = addedIds.filter((id) => clipMediaType(findClip(id) ?? {}) === "audio");
  if (audioIds.length) await tool("set_clip_properties", { clipIds: audioIds, volume: 0 });
  if (videoIds.length) {
    await tool("apply_effect", {
      clipIds: videoIds,
      type: "blur",
      params: { radius: Number($("effect-blur-radius").value) || 18 }
    });
  }
  state.selectedClip = clip.id;
  state.selectedClips = new Set([clip.id]);
  renderTimeline();
  renderSelection();
}

export function initEffectControls() {
  $("apply-blur").onclick = () => toggleBlurFromUi().catch((error) => log(error.message));
  $("background-blur").onclick = () => toggleBlurredFillFromUi().catch((error) => log(error.message));

  for (const id of ["effect-brightness", "effect-contrast", "effect-saturation"]) {
    $(id).addEventListener("input", () => {
      const clipIds = selectedClipIds().filter((clipId) => clipMediaType(findClip(clipId)) !== "audio");
      const params = {
        brightness: Number($("effect-brightness").value) / 100,
        contrast: Number($("effect-contrast").value) / 100,
        saturation: Number($("effect-saturation").value) / 100
      };
      if (clipIds.length) scheduleInspectorSave("color", () => tool("apply_color", { clipIds, ...params }), 240);
    });
  }

  $("effect-blur-radius").addEventListener("input", () => {
    const clipIds = selectedClipIds().filter((id) => hasBlurEffect(findClip(id)));
    if (!clipIds.length) return;
    const radius = Math.max(0, Number($("effect-blur-radius").value) || 0);
    scheduleInspectorSave("clip-blur", () => tool("apply_effect", { clipIds, type: "blur", params: { radius } }), 240);
  });
}
