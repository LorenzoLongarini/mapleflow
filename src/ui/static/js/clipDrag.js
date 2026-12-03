import { tool } from "./api.js";
import {
  clipMediaType,
  expandLinkedClipIds,
  findClipLocation,
  isLinkedSourceAudioClip
} from "./clips.js";
import { cssEscape } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { renderMedia } from "./mediaLibrary.js";
import { setCurrentFrame } from "./playback.js";
import { schedulePreviewFrame } from "./preview.js";
import { selectionUnitClipIds } from "./selection.js";
import {
  clearTimelineAlignmentGuide,
  showTimelineAlignmentGuide,
  snapStartFrameResult
} from "./snapping.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { isMediaCompatibleWithTrack } from "./tracks.js";
import { clamp, formatTimecode } from "./util.js";

export function startFadeDrag(event, clip, edge, node, options = {}) {
  if (event.button !== 0) return;
  event.stopPropagation();
  event.preventDefault();
  const handle = event.currentTarget;
  const pointerId = event.pointerId;
  handle.classList.add("dragging");
  try { handle.setPointerCapture(pointerId); } catch { /* Ignore unavailable pointer capture. */ }
  const rect = node.getBoundingClientRect();
  const maxFrames = Math.max(0, Math.floor(clip.durationFrames / 2));
  let frames = edge === "in" ? (clip.fadeInFrames ?? 0) : (clip.fadeOutFrames ?? 0);

  const onMove = (moveEvent) => {
    const px = edge === "in" ? moveEvent.clientX - rect.left : rect.right - moveEvent.clientX;
    frames = clamp(Math.round(px / state.pxPerFrame), 0, maxFrames);
    const prefix = options.stylePrefix ? `${options.stylePrefix}-` : "";
    node.style.setProperty(edge === "in" ? `--${prefix}fade-in-w` : `--${prefix}fade-out-w`, `${frames * state.pxPerFrame}px`);
    handle.dataset.fadeLabel = fadeHandleLabel(edge, frames);
    handle.title = `${edge === "in" ? "Fade in" : "Fade out"}: ${frames} frames (${(frames / Math.max(1, state.timeline?.fps ?? 30)).toFixed(2)} s)`;
    moveEvent.preventDefault();
  };

  const onUp = async () => {
    document.removeEventListener("pointermove", onMove);
    handle.classList.remove("dragging");
    try { handle.releasePointerCapture(pointerId); } catch { /* Ignore stale pointer capture. */ }
    try {
      await tool("set_clip_properties", {
        clipIds: [clip.id],
        ...(edge === "in" ? { fadeInFrames: frames } : { fadeOutFrames: frames })
      });
      const selectedId = options.selectionClipId ?? clip.id;
      state.selectedClip = selectedId;
      state.selectedClips = selectionUnitClipIds(selectedId);
    } catch (error) {
      log(error.message);
      renderTimeline();
    }
  };

  document.addEventListener("pointermove", onMove);
  document.addEventListener("pointerup", onUp, { once: true });
}

export function fadeHandleLabel(edge, frames) {
  const seconds = frames / Math.max(1, state.timeline?.fps ?? 30);
  return `${edge === "in" ? "IN" : "OUT"} ${seconds.toFixed(seconds < 1 ? 2 : 1)}s`;
}

export function startClipPointerDrag(event, clip, sourceTrackIndex, node, options = {}) {
  event.preventDefault();
  const pointerId = event.pointerId;
  const startX = event.clientX;
  const nodeRect = node.getBoundingClientRect();
  const grabOffsetFrames = Math.max(0, Math.round((startX - nodeRect.left) / state.pxPerFrame));
  const originFrame = clip.startFrame;
  const thresholdPx = 3;
  const selectedIds = state.selectedClips.has(clip.id)
    ? new Set(state.selectedClips)
    : new Set([clip.id]);
  const moveIds = expandLinkedClipIds(selectedIds);
  const members = [...moveIds]
    .map((clipId) => findClipLocation(clipId))
    .filter(Boolean)
    .map(({ trackIndex, clip: member }) => ({
      clipId: member.id,
      trackIndex,
      startFrame: member.startFrame,
      durationFrames: member.durationFrames,
      mediaType: clipMediaType(member),
      // Linked source audio follows the video horizontally but stays on its
      // internal mix track when the unified AV lane is moved vertically.
      selected: selectedIds.has(member.id) && !isLinkedSourceAudioClip(member),
      node: document.querySelector(`.clip[data-clip-id="${cssEscape(member.id)}"]`)
    }));
  const groupStartFrame = Math.min(...members.map((member) => member.startFrame));
  const groupEndFrame = Math.max(...members.map((member) => member.startFrame + member.durationFrames));
  state.clipDrag = {
    clipId: clip.id,
    sourceTrackIndex,
    targetTrackIndex: sourceTrackIndex,
    originFrame,
    previewFrame: originFrame,
    previewDelta: 0,
    trackDelta: 0,
    members,
    selectedIds,
    groupStartFrame,
    groupDurationFrames: groupEndFrame - groupStartFrame,
    startX,
    grabOffsetFrames,
    moved: false
  };
  node.classList.add("dragging");
  try { node.setPointerCapture(pointerId); } catch { /* Ignore unavailable pointer capture. */ }

  const onMove = (moveEvent) => {
    const drag = state.clipDrag;
    if (!drag || drag.clipId !== clip.id) return;
    const deltaPx = moveEvent.clientX - startX;
    const laneInfo = timelineLaneAtPoint(moveEvent.clientX, moveEvent.clientY, clip);
    const requestedTrackIndex = laneInfo?.trackIndex ?? drag.targetTrackIndex;
    const requestedTrackDelta = requestedTrackIndex - sourceTrackIndex;
    const trackDelta = drag.members.every((member) => {
      const targetIndex = member.trackIndex + (member.selected ? requestedTrackDelta : 0);
      const target = state.timeline?.tracks?.[targetIndex];
      return target && isMediaCompatibleWithTrack(member.mediaType, target.type);
    }) ? requestedTrackDelta : 0;
    const targetTrackIndex = sourceTrackIndex + trackDelta;
    const rawFrame = laneInfo?.lane
      ? frameFromClientX(moveEvent.clientX, laneInfo.lane) - drag.grabOffsetFrames
      : originFrame + Math.round(deltaPx / state.pxPerFrame);
    const rawDelta = rawFrame - originFrame;
    const boundedDelta = Math.max(-drag.groupStartFrame, rawDelta);
    const snapResult = snapStartFrameResult(
      drag.groupStartFrame + boundedDelta,
      drag.groupDurationFrames,
      targetTrackIndex,
      new Set(drag.members.map((member) => member.clipId))
    );
    const snappedGroupStart = snapResult.frame;
    if (snapResult.anchorFrame !== null) {
      showTimelineAlignmentGuide(
        snapResult.anchorFrame,
        `${snapResult.alignedEdge === "end" ? "End" : "Start"} · ${formatTimecode(snapResult.anchorFrame, state.timeline.fps)}`
      );
    } else {
      clearTimelineAlignmentGuide();
    }
    const previewDelta = Math.max(-drag.groupStartFrame, snappedGroupStart - drag.groupStartFrame);
    const previewFrame = originFrame + previewDelta;
    drag.targetTrackIndex = targetTrackIndex;
    drag.previewFrame = previewFrame;
    drag.previewDelta = previewDelta;
    drag.trackDelta = trackDelta;
    drag.moved = drag.moved || Math.abs(deltaPx) > thresholdPx || targetTrackIndex !== sourceTrackIndex;
    for (const member of drag.members) {
      if (!member.node) continue;
      member.node.style.left = `${(member.startFrame + previewDelta) * state.pxPerFrame}px`;
      member.node.classList.toggle("moving", drag.moved);
      member.node.classList.toggle("moving-together", drag.moved && drag.members.length > 1);
      const memberTrackDelta = member.selected ? trackDelta : 0;
      const targetLane = document.querySelector(`.track-lane[data-track-index="${member.trackIndex + memberTrackDelta}"]`);
      if (targetLane && member.node.parentElement !== targetLane) targetLane.appendChild(member.node);
    }
    moveEvent.preventDefault();
  };

  const onUp = async (upEvent) => {
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", onUp);
    try { node.releasePointerCapture(pointerId); } catch { /* Ignore stale pointer capture. */ }
    const drag = state.clipDrag;
    state.clipDrag = null;
    clearTimelineAlignmentGuide();
    for (const member of drag?.members ?? []) member.node?.classList.remove("dragging", "moving", "moving-together");
    if (!drag || drag.clipId !== clip.id || !drag.moved) {
      if (options.toggleOffOnClick) {
        for (const id of selectionUnitClipIds(clip.id)) state.selectedClips.delete(id);
        state.selectedClip = [...state.selectedClips][0] ?? null;
        if (!state.selectedClip) state.selectionAnchorClip = null;
        renderSelection();
        renderMedia();
      }
      if (state.currentFrame < clip.startFrame || state.currentFrame >= clip.startFrame + clip.durationFrames) {
        setCurrentFrame(clip.startFrame);
      }
      renderTimeline();
      // The preview draws the selection outline and handles, and nothing else
      // redraws it while the playhead stays where it is.
      schedulePreviewFrame(state.currentFrame, true);
      return;
    }
    try {
      await tool("move_clips", {
        // Only visible/user-controlled clips need explicit destinations. The
        // editor expands linked source audio itself and can re-home that
        // hidden companion if its internal mix lane is occupied.
        moves: drag.members.filter((member) => member.selected).map((member) => ({
          clipId: member.clipId,
          toTrack: member.trackIndex + (member.selected ? drag.trackDelta : 0),
          toFrame: member.startFrame + drag.previewDelta
        }))
      });
      state.selectedClip = clip.id;
      state.selectedClips = new Set(drag.selectedIds);
      setCurrentFrame(Math.max(0, drag.previewFrame));
    } catch (error) {
      log(error.message);
      renderTimeline();
    }
    upEvent.preventDefault();
  };

  document.addEventListener("pointermove", onMove);
  document.addEventListener("pointerup", onUp, { once: true });
}

function timelineLaneAtPoint(clientX, clientY, clip) {
  const lane = document.elementFromPoint(clientX, clientY)?.closest?.(".track-lane");
  if (!lane) return null;
  const trackIndex = Number(lane.dataset.trackIndex);
  if (!Number.isInteger(trackIndex)) return null;
  const track = state.timeline?.tracks?.[trackIndex];
  if (!track || !isMediaCompatibleWithTrack(clipMediaType(clip), track.type)) return null;
  return { lane, trackIndex };
}

function frameFromClientX(clientX, lane) {
  const rect = lane.getBoundingClientRect();
  return Math.max(0, Math.round((clientX - rect.left) / state.pxPerFrame));
}
