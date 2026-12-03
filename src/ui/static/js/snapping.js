import { escapeHtml } from "./dom.js";
import { selectionUnitClipIds } from "./selection.js";
import { state } from "./state.js";

export function snapFrame(frame) {
  if (!state.snap) return frame;
  const grid = Math.max(1, Math.round(state.timeline.fps / 6));
  const gridFrame = Math.round(frame / grid) * grid;
  const threshold = Math.max(2, Math.round(8 / Math.max(1, state.pxPerFrame)));
  const edges = [0, state.timeline.totalFrames, state.currentFrame];
  for (const track of state.timeline.tracks) {
    for (const clip of track.clips) {
      edges.push(clip.startFrame, clip.startFrame + clip.durationFrames);
    }
  }
  const edge = edges.find((candidate) => Math.abs(candidate - frame) <= threshold);
  return Math.max(0, edge ?? gridFrame);
}

export function snapStartFrameResult(startFrame, durationFrames, trackIndex, excludeClipId = null) {
  if (!state.snap || !state.timeline) {
    return { frame: Math.max(0, startFrame), anchorFrame: null, alignedEdge: null };
  }
  const grid = Math.max(1, Math.round(state.timeline.fps / 6));
  const gridFrame = Math.round(startFrame / grid) * grid;
  const threshold = Math.max(2, Math.round(16 / Math.max(1, state.pxPerFrame)));
  const anchors = [0, state.currentFrame];
  // Anchors come from every track, not just the target one: aligning a text
  // or sticker to a cut on the video track is the main use of snapping.
  const tracks = state.timeline.tracks;
  const excluded = excludeClipId instanceof Set
    ? excludeClipId
    : new Set(excludeClipId ? [excludeClipId] : []);
  for (const track of tracks) {
    for (const clip of track.clips ?? []) {
      if (excluded.has(clip.id)) continue;
      anchors.push(clip.startFrame, clip.startFrame + clip.durationFrames);
    }
  }
  const endFrame = startFrame + durationFrames;
  let best = gridFrame;
  let bestDelta = threshold + 1;
  let anchorFrame = null;
  let alignedEdge = null;
  for (const anchor of anchors) {
    const startDelta = Math.abs(anchor - startFrame);
    if (startDelta < bestDelta) {
      best = anchor;
      bestDelta = startDelta;
      anchorFrame = anchor;
      alignedEdge = "start";
    }
    const endDelta = Math.abs(anchor - endFrame);
    if (endDelta < bestDelta) {
      best = anchor - durationFrames;
      bestDelta = endDelta;
      anchorFrame = anchor;
      alignedEdge = "end";
    }
  }
  if (bestDelta <= threshold) {
    return { frame: Math.max(0, best), anchorFrame, alignedEdge };
  }
  return { frame: Math.max(0, gridFrame), anchorFrame: null, alignedEdge: null };
}

export function snapStartFrame(startFrame, durationFrames, trackIndex, excludeClipId = null) {
  return snapStartFrameResult(startFrame, durationFrames, trackIndex, excludeClipId).frame;
}

function snapDelta(delta) {
  if (!state.snap) return delta;
  const grid = Math.max(1, Math.round(state.timeline.fps / 6));
  return Math.round(delta / grid) * grid;
}

// Trim snapping: the dragged edge clicks onto clip edges and cuts on every
// track (and onto the playhead/timeline start), so a title can be stretched
// to end exactly at a cut on the video track below it.
export function snapTrimDeltaResult(clip, edge, delta) {
  if (!state.snap || !state.timeline) return { delta, anchorFrame: null };
  const threshold = Math.max(2, Math.round(16 / Math.max(1, state.pxPerFrame)));
  const movingEdge = edge === "left"
    ? clip.startFrame + delta
    : clip.startFrame + clip.durationFrames + delta;
  const anchors = [0, state.timeline.totalFrames, state.currentFrame];
  const excluded = selectionUnitClipIds(clip.id);
  for (const track of state.timeline.tracks) {
    for (const other of track.clips ?? []) {
      if (excluded.has(other.id)) continue;
      anchors.push(other.startFrame, other.startFrame + other.durationFrames);
    }
  }
  let best = null;
  let bestDistance = threshold + 1;
  for (const anchor of anchors) {
    const distance = Math.abs(anchor - movingEdge);
    if (distance < bestDistance) {
      best = anchor;
      bestDistance = distance;
    }
  }
  if (best === null) return { delta: snapDelta(delta), anchorFrame: null };
  return {
    delta: edge === "left"
      ? best - clip.startFrame
      : best - (clip.startFrame + clip.durationFrames),
    anchorFrame: best
  };
}

export function clearTimelineAlignmentGuide() {
  document.querySelectorAll(".timeline-alignment-guide").forEach((guide) => guide.remove());
}

export function showTimelineAlignmentGuide(frame, label) {
  clearTimelineAlignmentGuide();
  const lanes = [...document.querySelectorAll(".ruler-lane, .track-lane")];
  lanes.forEach((lane, index) => {
    const guide = document.createElement("div");
    guide.className = "timeline-alignment-guide";
    guide.style.left = `${frame * state.pxPerFrame}px`;
    if (index === 0) guide.innerHTML = `<span>${escapeHtml(label)}</span>`;
    lane.appendChild(guide);
  });
}
