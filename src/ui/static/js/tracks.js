import { tool } from "./api.js";
import { $ } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { renderMedia } from "./mediaLibrary.js";
import { syncTimelineSelectionClasses } from "./selection.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";

export function updateTrackReorderTarget(event, row, targetTrack) {
  if (!state.trackReorder || targetTrack === state.trackReorder.fromTrack) return;
  event.preventDefault();
  event.stopPropagation();
  const before = event.clientY < row.getBoundingClientRect().top + row.clientHeight / 2;
  document.querySelectorAll(".track.reorder-before, .track.reorder-after")
    .forEach((node) => node.classList.remove("reorder-before", "reorder-after"));
  row.classList.add(before ? "reorder-before" : "reorder-after");
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
}

export function clearTrackReorderTarget(event, row) {
  if (!state.trackReorder) return;
  const next = event.relatedTarget;
  if (next instanceof Node && row.contains(next)) return;
  row.classList.remove("reorder-before", "reorder-after");
}

export async function finishTrackReorder(event, targetTrack, row) {
  const reorder = state.trackReorder;
  if (!reorder || targetTrack === reorder.fromTrack) return;
  event.preventDefault();
  event.stopPropagation();
  const before = event.clientY < row.getBoundingClientRect().top + row.clientHeight / 2;
  let toTrack = targetTrack + (before ? 0 : 1);
  if (reorder.fromTrack < toTrack) toTrack -= 1;
  clearTrackReorderUi();
  if (toTrack === reorder.fromTrack) return;
  await tool("move_tracks", { fromTrack: reorder.fromTrack, toTrack });
}

export function clearTrackReorderUi() {
  state.trackReorder = null;
  document.querySelectorAll(".track.reorder-before, .track.reorder-after")
    .forEach((node) => node.classList.remove("reorder-before", "reorder-after"));
}

export async function removeTrackFromUi(trackIndex) {
  const track = state.timeline?.tracks?.[trackIndex];
  if (!track) return;
  const clipCount = track.clips?.length ?? 0;
  if (clipCount > 0 && !window.confirm(`Delete ${track.label || `Track ${trackIndex + 1}`} and ${clipCount} clip(s)?`)) return;
  await tool("remove_tracks", { trackIndexes: [trackIndex] });
  if (state.activeTrackId === track.id) state.activeTrackId = null;
  state.selectedClip = null;
  state.selectedClips = new Set();
  renderTimeline();
}

export async function toggleTrackPropertyFromUi(trackIndex, property) {
  const track = state.timeline?.tracks?.[trackIndex];
  if (!track || !["hidden", "muted", "syncLocked"].includes(property)) return;
  await tool("set_track_properties", {
    trackIndex,
    [property]: !track[property]
  });
}

export function primaryVideoTrackIndex() {
  if (!state.timeline) return undefined;
  // Higher indexes render behind lower overlay levels. The last video track
  // is therefore the stable editorial/base track used for appended footage.
  for (let index = state.timeline.tracks.length - 1; index >= 0; index -= 1) {
    if (state.timeline.tracks[index].type === "video") return index;
  }
  return undefined;
}

export function activeTrackIndex(expectedType) {
  if (!state.activeTrackId || !state.timeline) return undefined;
  const index = state.timeline.tracks.findIndex((track) =>
    track.id === state.activeTrackId && (!expectedType || track.type === expectedType));
  return index >= 0 ? index : undefined;
}

export function selectTrackState(trackIndex) {
  const track = state.timeline?.tracks?.[trackIndex];
  if (!track) return;
  state.activeTrackId = track.id;
  state.selectedClip = null;
  state.selectedClips = new Set();
  state.selectedTransitionCut = null;
  state.selectedMedia = null;
  syncTimelineSelectionClasses();
  syncTimelineTrackSelectionClasses();
  renderSelection();
  renderMedia();
}

export function syncTimelineTrackSelectionClasses() {
  for (const row of document.querySelectorAll(".track[data-track-index]")) {
    const index = Number(row.dataset.trackIndex);
    row.classList.toggle("active", state.timeline?.tracks?.[index]?.id === state.activeTrackId);
  }
}

export function isMediaCompatibleWithTrack(mediaType, trackType) {
  if (!mediaType || !trackType) return false;
  if (mediaType === "text" || trackType === "text") return mediaType === "text" && trackType === "text";
  return mediaType === trackType || (mediaType !== "audio" && trackType !== "audio");
}

export function trackRangeIsFree(trackIndex, startFrame, durationFrames) {
  const track = state.timeline?.tracks?.[trackIndex];
  if (!track) return true;
  const endFrame = startFrame + durationFrames;
  return track.clips.every((clip) => clip.startFrame + clip.durationFrames <= startFrame || clip.startFrame >= endFrame);
}

async function addEmptyVisualLayer() {
  const result = await tool("add_tracks", { entries: [{ type: "video", index: 0 }] });
  state.activeTrackId = result.addedTracks?.[0]?.trackId ?? null;
  renderTimeline();
  log("Added an empty visual layer above the timeline.");
}

export function initTrackControls() {
  $("add-layer").onclick = () => addEmptyVisualLayer().catch((error) => log(error.message));
}
