import { tool } from "./api.js";
import { adjacentClip, clipMediaType } from "./clips.js";
import { $, cssEscape } from "./dom.js";
import { log } from "./log.js";
import { renderTransport } from "./playback.js";
import { selectionUnitClipIds } from "./selection.js";
import {
  clearTimelineAlignmentGuide,
  showTimelineAlignmentGuide,
  snapTrimDeltaResult
} from "./snapping.js";
import { state } from "./state.js";
import { clamp, formatTimecode } from "./util.js";

export function startTrim(event, clip, edge, trackIndex) {
  event.preventDefault();
  event.stopPropagation();
  const startX = event.clientX;
  const pointerId = event.pointerId;
  event.target.setPointerCapture(pointerId);
  const affectedNodes = timelineTrimPreviewNodes(clip, edge, trackIndex);
  affectedNodes.forEach((node) => node.classList.add("trimming"));

  const onPointerMove = (moveEvent) => {
    const snapResult = snapTrimDeltaResult(clip, edge, Math.round((moveEvent.clientX - startX) / state.pxPerFrame));
    if (snapResult.anchorFrame !== null) {
      showTimelineAlignmentGuide(
        snapResult.anchorFrame,
        `${edge === "left" ? "Start" : "End"} · ${formatTimecode(snapResult.anchorFrame, state.timeline.fps)}`
      );
    } else {
      clearTimelineAlignmentGuide();
    }
    updateTrimPreviewFields(clip, edge, trackIndex, snapResult.delta);
  };

  const onPointerUp = async (upEvent) => {
    event.target.releasePointerCapture(pointerId);
    document.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("pointerup", onPointerUp);
    affectedNodes.forEach((node) => node.classList.remove("trimming"));
    const delta = snapTrimDeltaResult(clip, edge, Math.round((upEvent.clientX - startX) / state.pxPerFrame)).delta;
    clearTimelineAlignmentGuide();
    try {
      await applyTrimDelta(clip, edge, trackIndex, delta);
      state.selectedClip = clip.id;
      state.selectedClips = selectionUnitClipIds(clip.id);
    } catch (error) {
      log(error.message);
    }
  };

  document.addEventListener("pointermove", onPointerMove);
  document.addEventListener("pointerup", onPointerUp, { once: true });
}

function updateTrimPreviewFields(clip, edge, trackIndex, delta) {
  state.selectedClip = clip.id;
  const preview = previewTrimValues(clip, edge, trackIndex, delta);
  if (!preview) return;
  if (preview.startFrame !== undefined) $("clip-start").value = preview.startFrame;
  if (preview.durationFrames !== undefined) $("clip-duration").value = preview.durationFrames;
  if (preview.trimStartFrame !== undefined) $("clip-trim-start").value = preview.trimStartFrame;
  updateTimelineTrimPreview(clip, edge, trackIndex, preview);
}

function timelineTrimPreviewNodes(clip, edge, trackIndex) {
  const ids = new Set([clip.id]);
  if (state.trimMode === "roll") {
    const neighbor = adjacentClip(state.timeline?.tracks?.[trackIndex], clip, edge);
    if (neighbor) ids.add(neighbor.id);
  }
  return [...ids]
    .map((id) => document.querySelector(`.clip[data-clip-id="${cssEscape(id)}"]`))
    .filter(Boolean);
}

export function setTimelineClipPreviewRect(clipId, startFrame, durationFrames) {
  const node = document.querySelector(`.clip[data-clip-id="${cssEscape(clipId)}"]`);
  if (!node) return;
  node.style.left = `${Math.max(0, startFrame) * state.pxPerFrame}px`;
  node.style.width = `${Math.max(1, durationFrames * state.pxPerFrame)}px`;
}

function updateTimelineTrimPreview(clip, edge, trackIndex, preview) {
  if (state.trimMode === "slip") return;
  const startFrame = preview.startFrame ?? clip.startFrame;
  const durationFrames = preview.durationFrames ?? clip.durationFrames;
  setTimelineClipPreviewRect(clip.id, startFrame, durationFrames);
  if (state.trimMode !== "roll") return;
  const neighbor = adjacentClip(state.timeline?.tracks?.[trackIndex], clip, edge);
  if (!neighbor) return;
  const delta = edge === "right"
    ? durationFrames - clip.durationFrames
    : startFrame - clip.startFrame;
  if (edge === "right") {
    setTimelineClipPreviewRect(neighbor.id, neighbor.startFrame + delta, neighbor.durationFrames - delta);
  } else {
    setTimelineClipPreviewRect(neighbor.id, neighbor.startFrame, neighbor.durationFrames + delta);
  }
}

function previewTrimValues(clip, edge, trackIndex, delta) {
  if (state.trimMode === "slip") {
    return { trimStartFrame: Math.max(0, (clip.trimStartFrame ?? 0) + delta) };
  }
  if (state.trimMode === "roll") {
    const actual = constrainedRollDelta(clip, edge, trackIndex, delta);
    if (actual === null) return null;
    if (edge === "left") {
      return {
        startFrame: clip.startFrame + actual,
        durationFrames: clip.durationFrames - actual,
        trimStartFrame: (clip.trimStartFrame ?? 0) + actual
      };
    }
    return { durationFrames: clip.durationFrames + actual };
  }
  if (edge === "left") {
    const consumed = constrainedLeftTrimDelta(clip, delta, trackIndex);
    return {
      startFrame: clip.startFrame + consumed,
      durationFrames: clip.durationFrames - consumed,
      trimStartFrame: Math.max(0, (clip.trimStartFrame ?? 0) + consumed)
    };
  }
  return { durationFrames: Math.max(1, clip.durationFrames + delta) };
}

async function applyTrimDelta(clip, edge, trackIndex, delta) {
  if (state.trimMode === "slip") {
    await applySlipTrim(clip, delta);
    return;
  }
  if (state.trimMode === "roll") {
    await applyRollTrim(clip, edge, trackIndex, delta);
    return;
  }
  if (edge === "left") {
    await applyLeftTrim(clip, delta, trackIndex);
    return;
  }
  const actualDelta = await applyRightTrim(clip, delta);
  if ((state.trimMode === "ripple" || isMagneticTrackIndex(trackIndex)) && actualDelta !== 0) {
    await rippleLaterClips(clip, trackIndex, actualDelta);
  }
}

async function applyLeftTrim(clip, delta, trackIndex) {
  const consumed = constrainedLeftTrimDelta(clip, delta, trackIndex);
  if (consumed === 0) return;
  // Move first when extending left so the grown duration never overlaps the
  // clip that follows on the same track.
  if (consumed < 0) {
    await tool("move_clips", { moves: [{ clipId: clip.id, toFrame: clip.startFrame + consumed }] });
  }
  await tool("set_clip_properties", {
    clipIds: [clip.id],
    durationFrames: clip.durationFrames - consumed,
    trimStartFrame: Math.max(0, (clip.trimStartFrame ?? 0) + consumed)
  });
  if (consumed > 0) {
    await tool("move_clips", { moves: [{ clipId: clip.id, toFrame: clip.startFrame + consumed }] });
  }
}

async function applyRightTrim(clip, delta) {
  const newDuration = Math.max(1, clip.durationFrames + delta);
  const actualDelta = newDuration - clip.durationFrames;
  if (actualDelta === 0) return 0;
  await tool("set_clip_properties", { clipIds: [clip.id], durationFrames: newDuration });
  return actualDelta;
}

async function applySlipTrim(clip, delta) {
  const shift = Math.max(-(clip.trimStartFrame ?? 0), delta);
  if (shift === 0) return;
  await tool("set_clip_properties", {
    clipIds: [clip.id],
    trimStartFrame: (clip.trimStartFrame ?? 0) + shift
  });
}

async function rippleLaterClips(clip, trackIndex, delta) {
  const originalEnd = clip.startFrame + clip.durationFrames;
  const track = state.timeline.tracks[trackIndex];
  const later = (track?.clips ?? []).filter((candidate) => candidate.startFrame >= originalEnd && candidate.id !== clip.id);
  if (later.length === 0) return;
  await tool("move_clips", {
    moves: later.map((candidate) => ({ clipId: candidate.id, toFrame: Math.max(0, candidate.startFrame + delta) }))
  });
}

function isMagneticTrackIndex(trackIndex) {
  const track = state.timeline?.tracks?.[trackIndex];
  return Boolean(state.magnet && track && (track.type === "video" || track.type === "audio"));
}

export async function magnetizeTracks(trackIndexes) {
  if (!state.magnet || !state.timeline) return;
  const unique = [...new Set(trackIndexes)]
    .filter((trackIndex) => Number.isInteger(trackIndex) && isMagneticTrackIndex(trackIndex));
  for (const trackIndex of unique) {
    const track = state.timeline.tracks[trackIndex];
    let cursor = 0;
    const moves = [];
    for (const clip of [...track.clips].sort((a, b) => a.startFrame - b.startFrame)) {
      if (clip.startFrame !== cursor) moves.push({ clipId: clip.id, toTrack: trackIndex, toFrame: cursor });
      cursor += clip.durationFrames;
    }
    if (moves.length) await tool("move_clips", { moves });
  }
}

async function applyRollTrim(clip, edge, trackIndex, delta) {
  const actual = constrainedRollDelta(clip, edge, trackIndex, delta);
  if (actual === null) throw new Error("Roll trim requires a touching clip at the edit point.");
  if (actual === 0) return;
  const track = state.timeline.tracks[trackIndex];
  const neighbor = adjacentClip(track, clip, edge);
  if (!neighbor) throw new Error("Roll trim requires a touching clip at the edit point.");

  if (edge === "right") {
    await tool("set_clip_properties", { clipIds: [clip.id], durationFrames: clip.durationFrames + actual });
    await tool("set_clip_properties", {
      clipIds: [neighbor.id],
      durationFrames: neighbor.durationFrames - actual,
      trimStartFrame: (neighbor.trimStartFrame ?? 0) + actual
    });
    await tool("move_clips", { moves: [{ clipId: neighbor.id, toFrame: neighbor.startFrame + actual }] });
    return;
  }

  await tool("set_clip_properties", { clipIds: [neighbor.id], durationFrames: neighbor.durationFrames + actual });
  await tool("set_clip_properties", {
    clipIds: [clip.id],
    durationFrames: clip.durationFrames - actual,
    trimStartFrame: (clip.trimStartFrame ?? 0) + actual
  });
  await tool("move_clips", { moves: [{ clipId: clip.id, toFrame: clip.startFrame + actual }] });
}

function constrainedLeftTrimDelta(clip, delta, trackIndex) {
  // Video and audio can only reveal material that exists before the trim
  // point; text, images and stickers have no source timing and extend freely.
  const type = clipMediaType(clip);
  const sourceLimit = type === "video" || type === "audio"
    ? (clip.trimStartFrame ?? 0)
    : Number.POSITIVE_INFINITY;
  const previousEnd = Number.isInteger(trackIndex) ? previousClipEndOnTrack(trackIndex, clip) : 0;
  const minDelta = Math.max(-Math.min(sourceLimit, clip.startFrame), previousEnd - clip.startFrame);
  const maxDelta = clip.durationFrames - 1;
  return clamp(delta, minDelta, maxDelta);
}

function previousClipEndOnTrack(trackIndex, clip) {
  const track = state.timeline?.tracks?.[trackIndex];
  let end = 0;
  for (const other of track?.clips ?? []) {
    if (other.id === clip.id) continue;
    const otherEnd = other.startFrame + other.durationFrames;
    if (otherEnd <= clip.startFrame) end = Math.max(end, otherEnd);
  }
  return end;
}

function constrainedRollDelta(clip, edge, trackIndex, delta) {
  const track = state.timeline.tracks[trackIndex];
  const neighbor = adjacentClip(track, clip, edge);
  if (!neighbor) return null;
  if (edge === "right") {
    const minDelta = Math.max(-(clip.durationFrames - 1), -(neighbor.trimStartFrame ?? 0), -neighbor.startFrame);
    const maxDelta = neighbor.durationFrames - 1;
    return clamp(delta, minDelta, maxDelta);
  }
  const minDelta = Math.max(-(neighbor.durationFrames - 1), -(clip.trimStartFrame ?? 0), -clip.startFrame);
  const maxDelta = clip.durationFrames - 1;
  return clamp(delta, minDelta, maxDelta);
}

export function setTrimMode(mode) {
  if (!["normal", "ripple", "roll", "slip"].includes(mode)) return;
  state.trimMode = mode;
  renderTransport();
}

export function initTrimModes() {
  for (const button of document.querySelectorAll("[data-trim-mode]")) {
    button.addEventListener("click", () => setTrimMode(button.dataset.trimMode));
  }
}
