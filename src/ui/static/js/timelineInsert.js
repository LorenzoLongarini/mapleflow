import { api, tool } from "./api.js";
import { addTranscriptMediaToTimeline } from "./captions.js";
import { clipMediaType, findClipLocation, timelineHasClips } from "./clips.js";
import { log } from "./log.js";
import { importFiles } from "./mediaLibrary.js";
import { setCurrentFrame } from "./playback.js";
import { refresh } from "./refresh.js";
import { snapStartFrame } from "./snapping.js";
import { addSoundEffectAt } from "./sounds.js";
import { state } from "./state.js";
import { generateLottieProxy, placeStickerClip } from "./stickers.js";
import { addTextTemplateAt } from "./text.js";
import { markNewTimelineClips } from "./timeline.js";
import {
  activeTrackIndex,
  isMediaCompatibleWithTrack,
  primaryVideoTrackIndex,
  trackRangeIsFree
} from "./tracks.js";
import { applyTransitionTemplateAt } from "./transitions.js";

export async function addMediaToTimeline(mediaRef, startFrame, requestedTrackIndex, options = {}) {
  const media = state.media.entries.find((item) => item.id === mediaRef);
  if (!media) throw new Error("The selected media is no longer in this project.");
  if (media.type === "text" && Array.isArray(media.transcriptSegments) && media.transcriptSegments.length > 0) {
    return addTranscriptMediaToTimeline(media, startFrame, requestedTrackIndex);
  }
  const durationFrames = durationFramesForMedia(media);
  const preferNewLayer = options.preferNewLayer ?? (media.type !== "audio" && media.type !== "video");
  let targetTrackIndex = await safeTrackForMedia(media, startFrame, durationFrames, requestedTrackIndex, preferNewLayer);
  let snappedStartFrame = snapStartFrame(startFrame, durationFrames, targetTrackIndex);
  if (!trackRangeIsFree(targetTrackIndex, snappedStartFrame, durationFrames)) {
    targetTrackIndex = await safeTrackForMedia(media, snappedStartFrame, durationFrames, undefined, true);
    snappedStartFrame = snapStartFrame(startFrame, durationFrames, targetTrackIndex);
  }
  const entry = {
    mediaRef,
    startFrame: snappedStartFrame,
    durationFrames,
    trimStartFrame: 0,
    trimEndFrame: 0
  };
  if (targetTrackIndex !== undefined) entry.trackIndex = targetTrackIndex;
  const targetTrackId = state.timeline?.tracks?.[targetTrackIndex]?.id ?? null;
  const result = await tool("add_clips", { entries: [entry] });
  state.selectedMedia = mediaRef;
  if (targetTrackId && state.timeline?.tracks?.some((track) => track.id === targetTrackId)) {
    state.activeTrackId = targetTrackId;
  }
  setCurrentFrame(snappedStartFrame);
  const addedIds = result.addedClipIds ?? [];
  markNewTimelineClips(addedIds);
  return addedIds;
}

export function defaultAddTargetForMedia(mediaRef) {
  const media = state.media.entries.find((item) => item.id === mediaRef);
  if (media?.type === "video") {
    return { trackIndex: primaryVideoTrackIndex(), frame: Math.max(0, state.currentFrame) };
  }
  return { trackIndex: undefined, frame: Math.max(0, state.currentFrame) };
}

function videoInsertionFrame(trackIndex, playheadFrame) {
  const track = state.timeline?.tracks?.[trackIndex];
  if (!track) return Math.max(0, playheadFrame);
  const frame = Math.max(0, Math.round(playheadFrame));
  const clips = [...track.clips].sort((a, b) => a.startFrame - b.startFrame);
  const underPlayhead = clips.find((clip) => frame >= clip.startFrame && frame < clip.startFrame + clip.durationFrames);
  if (!underPlayhead) return frame;
  const midpoint = underPlayhead.startFrame + underPlayhead.durationFrames / 2;
  return frame < midpoint ? underPlayhead.startFrame : underPlayhead.startFrame + underPlayhead.durationFrames;
}

function insertionVideoTrackIndex(playheadFrame = state.currentFrame) {
  const explicit = activeTrackIndex("video");
  if (Number.isInteger(explicit)) return explicit;
  const selected = findClipLocation(state.selectedClip);
  if (selected && state.timeline?.tracks?.[selected.trackIndex]?.type === "video") return selected.trackIndex;
  const atCursor = (state.timeline?.tracks ?? [])
    .map((track, trackIndex) => ({ track, trackIndex }))
    .filter(({ track }) => track.type === "video" && track.clips.some((clip) =>
      playheadFrame >= clip.startFrame && playheadFrame < clip.startFrame + clip.durationFrames
    ));
  // The last visual track is the base edit sequence; choose it when the
  // cursor overlaps multiple visual layers and no lane was selected.
  return atCursor.at(-1)?.trackIndex ?? primaryVideoTrackIndex();
}

export async function insertVideoAtPlayhead(mediaRef, options = {}) {
  const media = state.media.entries.find((item) => item.id === mediaRef);
  if (!media || media.type !== "video") return addMediaToTimeline(mediaRef, state.currentFrame, undefined);
  const playheadFrame = Math.max(0, Number.isFinite(options.frame) ? Math.round(options.frame) : state.currentFrame);
  // A drop onto a concrete lane is an overlay placement, not a ripple insert.
  // It must never open a hole in the main sequence or shift unrelated lanes.
  if (Number.isInteger(options.trackIndex)) {
    return addMediaToTimeline(mediaRef, playheadFrame, options.trackIndex, { preferNewLayer: false });
  }
  const trackIndex = Number.isInteger(options.trackIndex) ? options.trackIndex : insertionVideoTrackIndex(playheadFrame);
  if (!Number.isInteger(trackIndex)) return addMediaToTimeline(mediaRef, 0, undefined);
  const atFrame = videoInsertionFrame(trackIndex, playheadFrame);
  const targetTrackId = state.timeline?.tracks?.[trackIndex]?.id ?? null;
  const result = await tool("insert_clips", {
    trackIndex,
    atFrame,
    entries: [{
      mediaRef,
      durationFrames: durationFramesForMedia(media),
      trimStartFrame: 0,
      trimEndFrame: 0
    }]
  });
  state.selectedMedia = mediaRef;
  if (targetTrackId && state.timeline?.tracks?.some((track) => track.id === targetTrackId)) {
    state.activeTrackId = targetTrackId;
  }
  setCurrentFrame(atFrame);
  const addedIds = result.addedClipIds ?? [];
  markNewTimelineClips(addedIds);
  return addedIds;
}

export function appendTargetForMedia(mediaRef) {
  const media = state.media.entries.find((item) => item.id === mediaRef);
  return {
    trackIndex: media?.type === "video" ? primaryVideoTrackIndex() : undefined,
    frame: media?.type === "video" ? Math.max(0, state.timeline.totalFrames ?? 0) : Math.max(0, state.currentFrame)
  };
}

export async function safeTrackForMedia(media, startFrame, durationFrames, requestedTrackIndex, preferNewLayer = false) {
  const visual = media.type !== "audio";
  const compatible = (track, index) => isMediaCompatibleWithTrack(media.type, track?.type) && trackRangeIsFree(index, startFrame, durationFrames);
  if (Number.isInteger(requestedTrackIndex) && compatible(state.timeline?.tracks?.[requestedTrackIndex], requestedTrackIndex)) {
    return requestedTrackIndex;
  }
  if (!preferNewLayer) {
    const freeIndex = state.timeline.tracks.findIndex((track, index) => compatible(track, index));
    if (freeIndex >= 0) return freeIndex;
  }
  const insertIndex = visual ? 0 : state.timeline.tracks.length;
  const newTrackType = media.type === "audio" ? "audio" : media.type === "text" ? "text" : "video";
  const result = await tool("add_tracks", { entries: [{ type: newTrackType, index: insertIndex }] });
  const addedTrackId = result.addedTracks?.[0]?.trackId;
  if (addedTrackId) state.activeTrackId = addedTrackId;
  return insertIndex;
}

function trackIndexForClipDrop(clipId, requestedTrackIndex) {
  if (requestedTrackIndex === undefined) return undefined;
  const loc = findClipLocation(clipId);
  if (!loc) return requestedTrackIndex;
  const requestedTrack = state.timeline?.tracks?.[requestedTrackIndex];
  if (isMediaCompatibleWithTrack(clipMediaType(loc.clip), requestedTrack?.type)) return requestedTrackIndex;
  return loc.trackIndex;
}

export function allowTimelineDrop(event) {
  if (!event.dataTransfer) return;
  event.preventDefault();
  const types = Array.from(event.dataTransfer.types ?? []);
  event.dataTransfer.dropEffect = types.includes("application/x-mapleflow-clip") ? "move" : "copy";
}

export async function handleTimelineDrop(event, trackIndex, frame) {
  event.preventDefault();
  const dropFrame = Math.max(0, frame);
  const template = templateFromDropEvent(event);
  if (template) {
    await handleTimelineTemplateDrop(template, dropFrame, trackIndex);
    return;
  }
  const clipId = event.dataTransfer?.getData("application/x-mapleflow-clip");
  if (clipId) {
    const toTrack = trackIndexForClipDrop(clipId, trackIndex);
    const loc = findClipLocation(clipId);
    const snappedFrame = snapStartFrame(dropFrame, loc?.clip?.durationFrames ?? 1, toTrack ?? loc?.trackIndex, clipId);
    await tool("move_clips", { moves: [{ clipId, ...(toTrack !== undefined ? { toTrack } : {}), toFrame: snappedFrame }] });
    state.selectedClip = clipId;
    setCurrentFrame(snappedFrame);
    return;
  }
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length) {
    const mediaRefs = await importFiles(files);
    let cursor = timelineHasClips() ? dropFrame : 0;
    for (const mediaRef of mediaRefs) {
      const media = state.media.entries.find((item) => item.id === mediaRef);
      if (media?.type === "video") {
        await insertVideoAtPlayhead(mediaRef, { trackIndex, frame: cursor });
      } else {
        await addMediaToTimeline(mediaRef, cursor, trackIndex);
      }
      cursor += durationFramesForMedia(media);
    }
    return;
  }
  const mediaRef = event.dataTransfer?.getData("application/x-mapleflow-media") || event.dataTransfer?.getData("text/plain");
  if (mediaRef) {
    const media = state.media.entries.find((item) => item.id === mediaRef);
    if (media?.type === "video") await insertVideoAtPlayhead(mediaRef, { trackIndex, frame: timelineHasClips() ? dropFrame : 0 });
    else await addMediaToTimeline(mediaRef, timelineHasClips() ? dropFrame : 0, trackIndex);
  }
}

export function templateFromDropEvent(event) {
  const custom = event.dataTransfer?.getData("application/x-mapleflow-template");
  const plain = event.dataTransfer?.getData("text/plain") ?? "";
  const raw = custom || (plain.startsWith("mapleflow-template:") ? plain.slice("mapleflow-template:".length) : "");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!["text", "transition", "asset", "sound"].includes(parsed?.kind)) return null;
    if (typeof parsed.type !== "string" || parsed.type.length === 0) return null;
    return { kind: parsed.kind, type: parsed.type, name: typeof parsed.name === "string" ? parsed.name : undefined };
  } catch {
    return null;
  }
}

async function handleTimelineTemplateDrop(template, frame, trackIndex) {
  if (template.kind === "text") {
    await addTextTemplateAt(template.type, frame, trackIndex);
    return;
  }
  if (template.kind === "transition") {
    await applyTransitionTemplateAt(template.type, frame, trackIndex);
    return;
  }
  if (template.kind === "sound") {
    await addSoundEffectAt(template.type, frame, trackIndex);
    return;
  }
  if (template.kind === "asset") {
    await addAssetTemplateAt(template.type, template.name ?? "Sticker", frame, trackIndex);
  }
}

export async function addAssetTemplateAt(assetUrl, name, frame, trackIndex) {
  const existing = state.media?.entries.find((item) => item.name === name && item.type === "lottie");
  let mediaRef = existing?.id;
  if (!mediaRef) {
    const response = await fetch(assetUrl);
    if (!response.ok) throw new Error(`Unable to load sticker asset: HTTP ${response.status}`);
    const bytes = btoa(String.fromCharCode(...new Uint8Array(await response.arrayBuffer())));
    const result = await api("/api/tools/import_media", {
      method: "POST",
      body: JSON.stringify({
        name,
        source: { bytes, mimeType: "application/vnd.lottie+json" }
      })
    });
    mediaRef = result.mediaRef;
    await refresh();
    generateLottieProxy(mediaRef).catch((error) => log(`Sticker proxy failed: ${error.message}`));
  }
  await placeStickerClip(mediaRef, frame, trackIndex);
}

function durationFramesForMedia(media) {
  if (!media || !Number.isFinite(media.duration) || media.duration <= 0) return state.timeline.fps * 3;
  return Math.max(1, Math.round(media.duration * state.timeline.fps));
}

export function initTimelineLibraryDrag() {
  for (const chip of document.querySelectorAll('[draggable="true"][data-template-kind][data-template-type]')) {
    makeTemplateDraggable(chip, {
      kind: chip.dataset.templateKind,
      type: chip.dataset.templateType,
      ...(chip.dataset.assetName ? { name: chip.dataset.assetName } : {})
    });
  }
}

export function makeTemplateDraggable(node, template) {
  node.draggable = true;
  node.addEventListener("dragstart", (event) => {
    if (!event.dataTransfer) return;
    const payload = JSON.stringify(template);
    event.dataTransfer.setData("application/x-mapleflow-template", payload);
    event.dataTransfer.setData("text/plain", `mapleflow-template:${payload}`);
    event.dataTransfer.effectAllowed = "copy";
    node.classList.add("dragging");
    if (template.kind === "transition") document.body.classList.add("transition-dragging");
  });
  node.addEventListener("dragend", () => {
    node.classList.remove("dragging");
    if (template.kind === "transition") {
      document.body.classList.remove("transition-dragging");
      document.querySelectorAll(".transition-mark.drop-ready").forEach((mark) => mark.classList.remove("drop-ready"));
    }
  });
}

export function makeMediaDraggable(node, mediaRef) {
  node.draggable = true;
  node.addEventListener("dragstart", (event) => {
    if (!event.dataTransfer) return;
    event.dataTransfer.setData("application/x-mapleflow-media", mediaRef);
    event.dataTransfer.setData("text/plain", mediaRef);
    event.dataTransfer.effectAllowed = "copy";
    node.classList.add("dragging");
  });
  node.addEventListener("dragend", () => node.classList.remove("dragging"));
}
