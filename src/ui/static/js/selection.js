import { tool } from "./api.js";
import {
  expandLinkedClipIds,
  findClip,
  findClipLocation,
  isLinkedSourceAudioClip
} from "./clips.js";
import { $ } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { syncTimelineTrackSelectionClasses } from "./tracks.js";

export function syncGroupControls() {
  const selected = selectedClipIds().filter((id) => !isLinkedSourceAudioClip(findClip(id)));
  const groupIds = new Set(selected.map((id) => findClip(id)?.editGroupId).filter(Boolean));
  const isOneExistingGroup = selected.length > 1 && groupIds.size === 1
    && selected.every((id) => findClip(id)?.editGroupId === [...groupIds][0]);
  $("group-selected").disabled = selected.length < 2 || isOneExistingGroup;
  $("group-selected").textContent = selected.length > 1 ? `Group (${selected.length})` : "Group";
  $("ungroup-selected").disabled = groupIds.size === 0;
  $("ungroup-selected").textContent = groupIds.size > 0 ? `Ungroup (${selected.length})` : "Ungroup";
  $("selection-count").hidden = selected.length === 0;
  $("selection-count").textContent = `${selected.length} selected`;
  $("multi-select-toggle").classList.toggle("active", state.multiSelectMode);
  $("multi-select-toggle").setAttribute("aria-pressed", String(state.multiSelectMode));
}

export function selectedClipIds() {
  const requested = state.selectedClips.size > 0 ? [...state.selectedClips] : (state.selectedClip ? [state.selectedClip] : []);
  const live = requested.filter((id) => Boolean(findClip(id)));
  if (live.length !== requested.length) {
    state.selectedClips = new Set(live);
    if (!findClip(state.selectedClip)) state.selectedClip = live[0] ?? null;
  }
  return live;
}

// Keyboard actions target the selection, or the clip under the cursor when
// nothing is selected — so hovering a clip and pressing Del/Ctrl+C just works.
export function actionTargetClipIds() {
  const selected = selectedClipIds();
  if (selected.length > 0) return selected;
  if (!state.hoveredClip || !findClip(state.hoveredClip)) return [];
  return [...selectionUnitClipIds(state.hoveredClip)];
}

export function selectClipState(clipId, additive = false, range = false) {
  state.selectedTransitionCut = null;
  const unit = selectionUnitClipIds(clipId);
  const rangeUnit = range ? clipRangeSelection(state.selectionAnchorClip, clipId) : null;
  if (rangeUnit) {
    if (additive) {
      for (const id of rangeUnit) state.selectedClips.add(id);
    } else {
      state.selectedClips = rangeUnit;
    }
    state.selectedClip = clipId;
  } else if (additive || range) {
    const selected = [...unit].every((id) => state.selectedClips.has(id));
    for (const id of unit) {
      if (additive && selected) state.selectedClips.delete(id);
      else state.selectedClips.add(id);
    }
    state.selectedClip = selected ? ([...state.selectedClips][0] ?? null) : clipId;
  } else {
    state.selectedClips = unit;
    state.selectedClip = clipId;
  }
  if (!range || !state.selectionAnchorClip || !findClip(state.selectionAnchorClip)) {
    state.selectionAnchorClip = clipId;
  }
  state.selectedMedia = null;
  const location = findClipLocation(clipId);
  if (location) state.activeTrackId = state.timeline?.tracks?.[location.trackIndex]?.id ?? null;
  syncTimelineTrackSelectionClasses();
}

function clipRangeSelection(anchorId, targetId) {
  if (!anchorId || !state.selectedClips.has(anchorId)) return null;
  const anchor = findClipLocation(anchorId);
  const target = findClipLocation(targetId);
  if (!anchor || !target || anchor.trackIndex !== target.trackIndex) return null;
  const ordered = [...(state.timeline?.tracks?.[target.trackIndex]?.clips ?? [])]
    .sort((a, b) => a.startFrame - b.startFrame || a.id.localeCompare(b.id));
  const anchorIndex = ordered.findIndex((clip) => clip.id === anchorId);
  const targetIndex = ordered.findIndex((clip) => clip.id === targetId);
  if (anchorIndex < 0 || targetIndex < 0) return null;
  const start = Math.min(anchorIndex, targetIndex);
  const end = Math.max(anchorIndex, targetIndex);
  const ids = new Set();
  for (const clip of ordered.slice(start, end + 1)) {
    for (const id of selectionUnitClipIds(clip.id)) ids.add(id);
  }
  return ids;
}

export function selectionUnitClipIds(clipId) {
  const clip = findClip(clipId);
  if (!clip) return new Set([clipId]);
  return expandLinkedClipIds(new Set([clipId]));
}

export async function groupSelectedClipsFromUi() {
  const clipIds = selectedClipIds().filter((id) => !isLinkedSourceAudioClip(findClip(id)));
  if (clipIds.length < 2) return log("Select at least two clips with Ctrl+click, or select a range with Shift+click, then choose Group.");
  const result = await tool("group_clips", { clipIds });
  state.selectedClips = new Set(result.clipIds ?? clipIds);
  state.selectedClip = result.clipIds?.[0] ?? clipIds[0];
  state.multiSelectMode = false;
  renderTimeline();
  renderSelection();
  log(`Grouped ${state.selectedClips.size} clips. Drag any one of them to move the whole group.`);
}

export async function ungroupSelectedClipsFromUi() {
  const clipIds = selectedClipIds();
  if (!clipIds.some((id) => Boolean(findClip(id)?.editGroupId))) return log("The selection is not grouped.");
  const result = await tool("ungroup_clips", { clipIds });
  state.selectedClips = new Set(result.clipIds ?? clipIds);
  state.selectedClip = result.clipIds?.[0] ?? clipIds[0] ?? null;
  renderTimeline();
  renderSelection();
  log(`Separated ${result.clipIds?.length ?? clipIds.length} clips from their group.`);
}

export async function toggleSelectedClipGroupingFromUi() {
  const clipIds = selectedClipIds();
  if (clipIds.some((id) => Boolean(findClip(id)?.editGroupId))) {
    await ungroupSelectedClipsFromUi();
  } else {
    await groupSelectedClipsFromUi();
  }
}

function toggleMultiSelectMode() {
  state.multiSelectMode = !state.multiSelectMode;
  syncGroupControls();
  log(state.multiSelectMode
    ? "Selection mode active: click any number of clips, then choose Group."
    : "Selection mode closed.");
}

export function syncTimelineSelectionClasses() {
  for (const node of document.querySelectorAll(".clip[data-clip-id]")) {
    node.classList.toggle("selected", state.selectedClips.has(node.dataset.clipId));
  }
}

export function initSelectionControls() {
  $("multi-select-toggle").onclick = () => toggleMultiSelectMode();
  $("group-selected").onclick = () => groupSelectedClipsFromUi().catch((error) => log(error.message));
  $("ungroup-selected").onclick = () => ungroupSelectedClipsFromUi().catch((error) => log(error.message));
}
