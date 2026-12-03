import { sourceSecondsForClip } from "./clipGeometry.js";
import { allTimelineClipLocations, clipMediaType } from "./clips.js";
import { $, cssEscape } from "./dom.js";
import { isRealtimeBackgroundMaskEffect, renderMaskEditorOverlay } from "./mask.js";
import { clearPreviewContent, ensurePreviewGridOverlay, fitPreviewStage } from "./preview.js";
import { releasePreviewAudioElement, syncPreviewAudio } from "./previewAudio.js";
import {
  canReusePreviewLayer,
  createPreviewLayer,
  ensurePreviewLayerMedia,
  releasePreviewLayer,
  updatePreviewLayer
} from "./previewLayers.js";
import { validBackgroundColor } from "./settings.js";
import { state } from "./state.js";

export function directTimelineVideoClip(frame) {
  const visible = visibleVisualClipsAt(frame);
  if (visible.length !== 1) return null;
  const clip = visible[0].clip;
  if (clipMediaType(clip) !== "video" || (clip.effects ?? []).some((effect) => effect.enabled !== false)) return null;
  return clip;
}

export function visibleVisualClipsAt(frame) {
  if (!state.timeline) return [];
  return state.timeline.tracks
    .map((track, trackIndex) => ({ track, trackIndex }))
    .filter(({ track }) => track.type !== "audio" && !track.hidden)
    .flatMap(({ track, trackIndex }) => track.clips.map((clip) => ({ clip: effectivePreviewClip(track, clip), track, trackIndex })))
    .filter(({ clip, track }) =>
      clipMediaType(clip) !== "audio" &&
      frame >= clip.startFrame - crossfadeBackHoldFrames(track, clip) &&
      frame < clip.startFrame + clip.durationFrames + crossfadeHoldFrames(track, clip))
    .map((entry) => ({
      ...entry,
      held: frame < entry.clip.startFrame || frame >= entry.clip.startFrame + entry.clip.durationFrames
    }))
    // Held clips (crossfade hold windows) stack UNDER the clip that owns
    // this part of the timeline.
    .sort((a, b) => b.trackIndex - a.trackIndex || Number(b.held) - Number(a.held));
}

// Mirrors buttBackwardExtension in the renderer: a lone fade-out at a butt
// cut plays the incoming clip early underneath, turning it into a crossfade.
function crossfadeBackHoldFrames(track, clip) {
  if ((clip.fadeInFrames ?? 0) > 0) return 0;
  const predecessor = (track.clips ?? []).find((candidate) =>
    candidate.id !== clip.id &&
    clipMediaType(candidate) !== "audio" &&
    candidate.startFrame + candidate.durationFrames === clip.startFrame &&
    (candidate.fadeOutFrames ?? 0) > 0
  );
  return predecessor ? Math.min(predecessor.fadeOutFrames, clip.startFrame) : 0;
}

// Mirrors effectiveExportClip in the renderer: a fade-out meeting a fading-in
// clip head-on is treated as a crossfade, not a dip to black.
function effectivePreviewClip(track, clip) {
  if ((clip.fadeOutFrames ?? 0) <= 0 || clipMediaType(clip) === "audio") return clip;
  const end = clip.startFrame + clip.durationFrames;
  const successor = (track.clips ?? []).find((candidate) =>
    candidate.id !== clip.id &&
    clipMediaType(candidate) !== "audio" &&
    candidate.startFrame === end &&
    (candidate.fadeInFrames ?? 0) > 0
  );
  return successor ? { ...clip, fadeOutFrames: 0 } : clip;
}

// Mirrors the renderer: a clip without a fade-out is held under the fade-in
// window of the clip butted against it, so the cut previews as a crossfade.
function crossfadeHoldFrames(track, clip) {
  if ((clip.fadeOutFrames ?? 0) > 0) return 0;
  const end = clip.startFrame + clip.durationFrames;
  const successor = (track.clips ?? []).find((candidate) =>
    candidate.id !== clip.id &&
    clipMediaType(candidate) !== "audio" &&
    candidate.startFrame === end &&
    (candidate.fadeInFrames ?? 0) > 0
  );
  return successor ? successor.fadeInFrames : 0;
}

export function renderRealtimeTimelinePreview(frame) {
  const preview = $("preview");
  const visible = visibleVisualClipsAt(frame);
  if (visible.some(({ clip }) => !canRealtimePreviewClip(clip))) return false;
  const visibleIds = new Set(visible.map(({ clip }) => clip.id));
  const upcoming = state.playing
    ? upcomingVisualClipsAt(frame).filter(({ clip }) => !visibleIds.has(clip.id))
    : [];
  const staged = [...visible, ...upcoming];

  let stage = preview.querySelector(".preview-stage");
  // A library video and the timeline both render inside .preview-stage, but
  // only the latter may be updated incrementally. Reusing the library stage
  // leaves its paused <video> above the timeline layers, making playback look
  // frozen immediately after the selected media is inserted.
  let stageCreated = false;
  if (!stage || state.previewStageSignature !== "timeline") {
    clearPreviewContent();
    stage = document.createElement("div");
    stage.className = "preview-stage";
    preview.appendChild(stage);
    state.previewStageSignature = "timeline";
    stageCreated = true;
  }
  const layerSignature = staged
    .map(({ clip, trackIndex, held }) => `${clip.id}:${trackIndex}:${Number(held)}:${visibleIds.has(clip.id) ? "active" : "preload"}`)
    .join("|");
  const layersChanged = stage.dataset.layerSignature !== layerSignature;
  if (layersChanged) {
    purgeOrphanPreviewMedia();
    syncStageLayers(stage, staged, visibleIds);
    stage.dataset.layerSignature = layerSignature;
  }
  const stageSignature = `${state.timeline.width}x${state.timeline.height}:${validBackgroundColor(state.timeline.backgroundColor)}`;
  if (stageCreated || stage.dataset.stageSignature !== stageSignature) {
    stage.dataset.stageSignature = stageSignature;
    stage.style.aspectRatio = `${state.timeline.width} / ${state.timeline.height}`;
    stage.style.setProperty("--timeline-w", String(state.timeline.width));
    stage.style.setProperty("--timeline-h", String(state.timeline.height));
    stage.style.background = validBackgroundColor(state.timeline.backgroundColor);
    fitPreviewStage(stage);
    ensurePreviewGridOverlay(stage);
  }

  for (const { clip } of visible) {
    const layer = stage.querySelector(`[data-clip-id="${cssEscape(clip.id)}"]`);
    if (!layer) continue;
    layer.classList.remove("preview-preload");
    updatePreviewLayer(layer, clip, frame);
  }
  for (const { clip } of upcoming) {
    const layer = stage.querySelector(`[data-clip-id="${cssEscape(clip.id)}"]`);
    if (layer) primeUpcomingPreviewLayer(layer, clip);
  }
  syncPreviewAudio(frame);

  if (state.maskEditing) renderMaskEditorOverlay();
  return true;
}

function upcomingVisualClipsAt(frame) {
  if (!state.timeline) return [];
  const horizon = Math.max(1, Math.round(state.timeline.fps * 1.5));
  const candidates = state.timeline.tracks
    .map((track, trackIndex) => ({ track, trackIndex }))
    .filter(({ track }) => track.type !== "audio" && !track.hidden)
    .flatMap(({ track, trackIndex }) => track.clips.map((clip) => ({ clip, track, trackIndex, held: false })))
    .filter(({ clip }) => clipMediaType(clip) === "video" && clip.startFrame > frame && clip.startFrame <= frame + horizon)
    .sort((a, b) => a.clip.startFrame - b.clip.startFrame || b.trackIndex - a.trackIndex);
  // Preloading every nearby lane can start many decoders at once and negate
  // the benefit. The nearest clip on at most two lanes covers ordinary cuts.
  return candidates
    .filter((entry, index, rows) => rows.findIndex((candidate) => candidate.trackIndex === entry.trackIndex) === index)
    .slice(0, 2);
}

function primeUpcomingPreviewLayer(layer, clip) {
  layer.classList.add("preview-preload");
  ensurePreviewLayerMedia(layer, clip);
  const targetSeconds = sourceSecondsForClip(clip, clip.startFrame);
  for (const video of layer.querySelectorAll("video")) {
    video.muted = true;
    video.volume = 0;
    video.preload = "auto";
    const prime = () => {
      if (Math.abs(video.currentTime - targetSeconds) > 0.08) {
        try { video.currentTime = targetSeconds; } catch { /* Metadata may still be loading. */ }
      }
    };
    if (video.readyState >= 1) prime();
    else if (video.dataset.preloadPrime !== clip.id) {
      video.dataset.preloadPrime = clip.id;
      video.addEventListener("loadedmetadata", prime, { once: true });
    }
  }
}

function canRealtimePreviewClip(clip) {
  const type = clipMediaType(clip);
  if (type === "lottie" && typeof window.lottie === "undefined") return false;
  if (!["video", "image", "text", "lottie"].includes(type)) return false;
  return (clip.effects ?? []).every((effect) => {
    if (effect.enabled === false) return true;
    const typeName = String(effect.type ?? "").toLowerCase();
    if (typeName === "background") return isRealtimeBackgroundMaskEffect(effect);
    return typeName === "color" || typeName.startsWith("color") || typeName === "blur" || typeName === "gaussian_blur";
  });
}

// Incremental stage sync: layers (and their <video> elements) persist across
// preview ticks and clip boundaries. Rebuilding everything on each change
// forced every video to reload and made multi-clip previews stutter.
function syncStageLayers(stage, visible, activeClipIds = null) {
  const wanted = new Set(visible.map(({ clip }) => clip.id));
  // A cut creates a new clip id, but contiguous split halves still point to
  // the same source time. Reassign the existing layer before removing stale
  // nodes so its <video> keeps decoding continuously across the boundary.
  for (const { clip, trackIndex } of visible) {
    if (stage.querySelector(`[data-clip-id="${cssEscape(clip.id)}"]`)) continue;
    const reusable = [...stage.children].find((layer) =>
      !layer.classList.contains("preview-grid-overlay") &&
      !wanted.has(layer.dataset.clipId) &&
      canReusePreviewLayer(layer, clip, trackIndex)
    );
    if (!reusable) continue;
    reusable.dataset.clipId = clip.id;
    reusable.dataset.mediaRef = clip.mediaRef ?? "";
    reusable.dataset.trackIndex = String(trackIndex);
    delete reusable.dataset.geometrySig;
  }
  const staleLayers = [...stage.children].filter((layer) =>
    !layer.classList.contains("preview-grid-overlay") && !wanted.has(layer.dataset.clipId));
  visible.forEach(({ clip, trackIndex }, index) => {
    let layer = stage.querySelector(`[data-clip-id="${cssEscape(clip.id)}"]`);
    if (layer && layer.dataset.mediaRef !== (clip.mediaRef ?? "")) {
      releasePreviewLayer(layer);
      layer.remove();
      layer = null;
    }
    if (!layer) layer = createPreviewLayer(clip, trackIndex);
    layer.dataset.trackIndex = String(trackIndex);
    if (stage.children[index] !== layer) stage.insertBefore(layer, stage.children[index] ?? null);
  });
  const incomingIsLoading = visible.some(({ clip }) =>
    (!activeClipIds || activeClipIds.has(clip.id))
    && stage.querySelector(`[data-clip-id="${cssEscape(clip.id)}"]`)?.classList.contains("pending-media"));
  for (const layer of staleLayers) {
    if (incomingIsLoading) {
      // Hold the last decoded frame under the incoming layer until its first
      // frame is ready. This prevents a black canvas flash at ordinary cuts.
      layer.classList.add("preview-stale");
      continue;
    }
    releasePreviewLayer(layer);
    layer.remove();
  }
}

function purgeOrphanPreviewMedia() {
  const liveClipIds = new Set(allTimelineClipLocations().map(({ clip }) => clip.id));
  for (const layer of [...$("preview").querySelectorAll(".preview-layer[data-clip-id]")]) {
    if (liveClipIds.has(layer.dataset.clipId)) continue;
    releasePreviewLayer(layer);
    layer.remove();
  }
  for (const audio of [...$("preview").querySelectorAll(".preview-audio-bus audio[data-clip-id]")]) {
    if (liveClipIds.has(audio.dataset.clipId)) continue;
    releasePreviewAudioElement(audio);
    audio.removeAttribute("src");
    audio.remove();
  }
}
