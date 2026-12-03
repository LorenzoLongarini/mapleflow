import { fadeHandleLabel, startClipPointerDrag, startFadeDrag } from "./clipDrag.js";
import {
  allTimelineClipLocations,
  clipDisplayName,
  clipMediaType,
  findClip,
  isLinkedSourceAudioClip,
  linkedAudioClipForVisualClip
} from "./clips.js";
import { showContextMenu } from "./contextMenu.js";
import { $, cssEscape, escapeHtml } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { mediaTypeAbbr, renderMedia } from "./mediaLibrary.js";
import { previewTransitionAtCut, seekToFrame } from "./playback.js";
import {
  selectClipState,
  selectionUnitClipIds,
  syncTimelineSelectionClasses
} from "./selection.js";
import { state } from "./state.js";
import {
  filmstripTileLayout,
  nearestFilmstripFrame,
  scheduleAdaptiveWaveforms,
  scheduleDetailedTimelineThumbnails
} from "./thumbnails.js";
import { allowTimelineDrop, handleTimelineDrop, templateFromDropEvent } from "./timelineInsert.js";
import {
  formatTimelineZoom,
  frameFromLaneEvent,
  frameFromTimelineEvent,
  timelineZoomBounds
} from "./timelineView.js";
import {
  clearTrackReorderTarget,
  clearTrackReorderUi,
  finishTrackReorder,
  removeTrackFromUi,
  selectTrackState,
  toggleTrackPropertyFromUi,
  updateTrackReorderTarget
} from "./tracks.js";
import { selectedTransitionDurationFrames } from "./transitionPanel.js";
import {
  applyTransitionPreset,
  cutKey,
  selectTransitionCut,
  transitionDetailsAtCut,
  transitionPreset
} from "./transitions.js";
import { startTrim } from "./trim.js";
import { clamp, formatTimecode, roundUi } from "./util.js";

export const TIMELINE_TRACK_LABEL_WIDTH = 138;
const TIMELINE_HORIZONTAL_PADDING = 24;

export function timelineFitLaneWidth(root) {
  return Math.max(120, root.clientWidth - TIMELINE_TRACK_LABEL_WIDTH - TIMELINE_HORIZONTAL_PADDING);
}

function timelineLaneWidth(root, total) {
  return Math.max(timelineFitLaneWidth(root), total * state.pxPerFrame);
}

export function timelinePlayheadLeft(frame) {
  return TIMELINE_HORIZONTAL_PADDING / 2 + TIMELINE_TRACK_LABEL_WIDTH + frame * state.pxPerFrame;
}

export function renderTimeline() {
  const root = $("timeline");
  // Rebuilding the DOM resets the scroll position, which yanked the view back
  // to the timeline start on every selection or edit. Restore it afterwards.
  const savedScrollLeft = root.scrollLeft;
  const savedScrollTop = root.scrollTop;
  root.innerHTML = "";
  const total = renderedTimelineTotalFrames();
  const fitWidth = timelineFitLaneWidth(root);
  const fitPxPerFrame = Math.max(0.001, Math.min(12, fitWidth / total));
  // Keep the visual scale stable as media is added. Re-fitting on every
  // insertion compressed earlier clips and obscured the clip that was just
  // added; overflow/zoom are much clearer than a shifting timeline.
  if (!Number.isFinite(state.timelineBasePxPerFrame) || state.timelineBasePxPerFrame <= 0) {
    state.timelineBasePxPerFrame = fitPxPerFrame;
  }
  const zoomBounds = timelineZoomBounds(root);
  state.zoom = clamp(state.zoom, zoomBounds.min, zoomBounds.max);
  state.pxPerFrame = Math.min(160, state.timelineBasePxPerFrame * state.zoom);
  $("zoom-level").textContent = formatTimelineZoom(state.zoom);
  $("zoom-level").title = `${roundUi(state.pxPerFrame)} pixels per frame`;
  $("zoom-out").disabled = state.zoom <= zoomBounds.min * 1.0001;
  $("zoom-in").disabled = state.zoom >= zoomBounds.max * 0.9999;
  root.ondragover = (event) => allowTimelineDrop(event);
  root.ondrop = (event) => handleTimelineDrop(event, undefined, frameFromTimelineEvent(event, root, { snap: true })).catch((error) => log(error.message));

  renderRuler(root, total);

  if (state.timeline.tracks.length === 0) {
    const empty = document.createElement("div");
    empty.className = "timeline-empty-drop";
    root.appendChild(empty);
  }

  state.timeline.tracks.forEach((track, trackIndex) => {
    // Source audio generated for an imported video is presented inside its
    // video clip. The physical audio track remains in the model so preview and
    // export keep their existing, sample-accurate audio pipeline.
    const visibleTrackClips = track.type === "audio"
      ? track.clips.filter((clip) => !isLinkedSourceAudioClip(clip))
      : track.clips;
    if (track.type === "audio" && visibleTrackClips.length === 0) return;
    const row = document.createElement("div");
    row.className = `track ${track.type === "video" ? "av-track" : ""} ${state.activeTrackId === track.id ? "active" : ""}`;
    row.dataset.trackIndex = String(trackIndex);
    row.dataset.trackType = track.type;
    const label = document.createElement("div");
    label.className = "track-label";
    label.innerHTML = [
      `<div class="track-label-header">`,
      `<span class="track-reorder-handle" draggable="true" title="Drag to change layer order" aria-label="Drag to change layer order">⠿</span>`,
      `<div class="track-label-main">`,
      `<div class="track-label-text">${escapeHtml(track.label || `Track ${trackIndex + 1}`)}</div>`,
      `<div class="track-actions">`,
      `<button class="track-action ${track.hidden ? "active" : ""}" data-track-toggle="hidden" title="Hide or show track">H</button>`,
      `<button class="track-action ${track.muted ? "active" : ""}" data-track-toggle="muted" title="Mute or unmute track">M</button>`,
      `<button class="track-action ${track.syncLocked !== false ? "active" : ""}" data-track-toggle="syncLocked" title="Toggle sync lock">L</button>`,
      `<button class="track-action track-delete" title="Delete track">Del</button>`,
      `</div>`,
      `</div>`,
      `</div>`,
      track.type === "video" ? "" : `<div class="track-label-type">${escapeHtml(track.type)}</div>`
    ].join("");
    const reorderHandle = label.querySelector(".track-reorder-handle");
    reorderHandle.addEventListener("dragstart", (event) => {
      state.trackReorder = { trackId: track.id, fromTrack: trackIndex };
      event.dataTransfer?.setData("application/x-mapleflow-track", String(trackIndex));
      event.dataTransfer?.setData("text/plain", "");
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    });
    reorderHandle.addEventListener("dragend", clearTrackReorderUi);
    row.addEventListener("dragover", (event) => updateTrackReorderTarget(event, row, trackIndex));
    row.addEventListener("dragleave", (event) => clearTrackReorderTarget(event, row));
    row.addEventListener("drop", (event) => finishTrackReorder(event, trackIndex, row).catch((error) => log(error.message)));
    for (const toggle of label.querySelectorAll("[data-track-toggle]")) {
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleTrackPropertyFromUi(trackIndex, toggle.dataset.trackToggle).catch((error) => log(error.message));
      });
    }
    label.querySelector(".track-delete")?.addEventListener("click", (event) => {
      event.stopPropagation();
      removeTrackFromUi(trackIndex).catch((error) => log(error.message));
    });
    label.addEventListener("click", () => selectTrackState(trackIndex));
    const lane = document.createElement("div");
    lane.className = "track-lane";
    lane.dataset.trackIndex = String(trackIndex);
    lane.dataset.trackType = track.type;
    const laneWidth = timelineLaneWidth(root, total);
    row.style.width = `${TIMELINE_TRACK_LABEL_WIDTH + laneWidth}px`;
    lane.style.width = `${laneWidth}px`;
    lane.onclick = (event) => {
      if (event.target !== lane) return;
      selectTrackState(trackIndex);
      seekToFrame(frameFromLaneEvent(event, lane));
    };
    lane.ondragover = (event) => {
      if (state.trackReorder) return updateTrackReorderTarget(event, row, trackIndex);
      allowTimelineDrop(event);
    };
    lane.ondrop = (event) => {
      if (state.trackReorder) {
        finishTrackReorder(event, trackIndex, row).catch((error) => log(error.message));
        return;
      }
      event.stopPropagation();
      const frame = frameFromLaneEvent(event, lane, { snap: true });
      handleTimelineDrop(event, trackIndex, frame).catch((error) => log(error.message));
    };
    for (const clip of visibleTrackClips) {
      const type = clipMediaType(clip);
      const linkedAudio = type === "video" ? linkedAudioClipForVisualClip(clip) : null;
      const node = document.createElement("button");
      node.className = `clip ${type} ${linkedAudio ? "has-linked-audio" : ""} ${clip.editGroupId ? "grouped" : ""} ${state.selectedClips.has(clip.id) ? "selected" : ""} ${state.newClipIds.has(clip.id) ? "is-new" : ""}`;
      node.draggable = false;
      node.dataset.clipId = clip.id;
      node.dataset.mediaRef = clip.mediaRef ?? "";
      node.dataset.type = type;
      node.style.left = `${clip.startFrame * state.pxPerFrame}px`;
      node.style.width = `${Math.max(1, clip.durationFrames * state.pxPerFrame)}px`;
      node.innerHTML = [
        `<span class="clip-handle left" data-edge="left"></span>`,
        clipVisualHtml(clip, type),
        linkedAudioVisualHtml(linkedAudio),
        `<span class="clip-title">${escapeHtml(clipDisplayName(clip, type))}</span>`,
        `<span class="clip-selection-badge" role="checkbox" aria-label="Add or remove clip from selection" aria-checked="${state.selectedClips.has(clip.id)}"></span>`,
        clip.editGroupId ? `<span class="clip-group-badge" title="Grouped clip">G</span>` : "",
        `<span class="clip-handle right" data-edge="right"></span>`
      ].join("");
      // Fade overlays: limit to half the clip width so they don't collide
      const maxFadeW = Math.max(0, (clip.durationFrames * state.pxPerFrame) / 2);
      node.style.setProperty("--fade-in-w", `${Math.min((clip.fadeInFrames ?? 0) * state.pxPerFrame, maxFadeW)}px`);
      node.style.setProperty("--fade-out-w", `${Math.min((clip.fadeOutFrames ?? 0) * state.pxPerFrame, maxFadeW)}px`);
      if (type === "audio") {
        for (const fadeEdge of ["in", "out"]) {
          const handle = document.createElement("span");
          handle.className = `fade-handle ${fadeEdge}`;
          const fadeFrames = fadeEdge === "in" ? (clip.fadeInFrames ?? 0) : (clip.fadeOutFrames ?? 0);
          handle.dataset.fadeLabel = fadeHandleLabel(fadeEdge, fadeFrames);
          handle.title = `${fadeEdge === "in" ? "Audio fade in" : "Audio fade out"}: ${(fadeFrames / Math.max(1, state.timeline?.fps ?? 30)).toFixed(2)} s · drag horizontally`;
          handle.addEventListener("pointerdown", (event) => startFadeDrag(event, clip, fadeEdge, node));
          node.appendChild(handle);
        }
      }
      if (linkedAudio) {
        node.style.setProperty("--audio-fade-in-w", `${Math.min((linkedAudio.fadeInFrames ?? 0) * state.pxPerFrame, maxFadeW)}px`);
        node.style.setProperty("--audio-fade-out-w", `${Math.min((linkedAudio.fadeOutFrames ?? 0) * state.pxPerFrame, maxFadeW)}px`);
        for (const fadeEdge of ["in", "out"]) {
          const handle = document.createElement("span");
          const fadeFrames = fadeEdge === "in" ? (linkedAudio.fadeInFrames ?? 0) : (linkedAudio.fadeOutFrames ?? 0);
          handle.className = `fade-handle audio-fade-handle ${fadeEdge}`;
          handle.dataset.fadeLabel = fadeHandleLabel(fadeEdge, fadeFrames);
          handle.title = `${fadeEdge === "in" ? "Audio fade in" : "Audio fade out"}: ${fadeFrames} frames · drag horizontally`;
          handle.addEventListener("pointerdown", (event) => startFadeDrag(event, linkedAudio, fadeEdge, node, {
            stylePrefix: "audio",
            selectionClipId: clip.id
          }));
          node.appendChild(handle);
        }
      }
      const selectionToggle = node.querySelector(".clip-selection-badge");
      selectionToggle.onpointerdown = (event) => {
        event.preventDefault();
        event.stopPropagation();
      };
      selectionToggle.onclick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        selectClipState(clip.id, true);
        renderTimeline();
        renderSelection();
      };
      node.onpointerdown = (event) => {
        if (event.button !== 0 || event.target?.classList?.contains("clip-handle")) return;
        node.dataset.pointerSelected = "1";
        if (state.multiSelectMode) {
          event.preventDefault();
          event.stopPropagation();
          selectClipState(clip.id, true, event.shiftKey);
          renderTimeline();
          renderSelection();
          return;
        }
        const toggle = event.ctrlKey || event.metaKey;
        const toggleOffOnClick = !event.shiftKey && !toggle && [...selectionUnitClipIds(clip.id)].every((id) => state.selectedClips.has(id));
        if (event.shiftKey || toggle || !state.selectedClips.has(clip.id)) {
          selectClipState(clip.id, toggle, event.shiftKey);
        }
        syncTimelineSelectionClasses();
        renderSelection();
        renderMedia();
        startClipPointerDrag(event, clip, trackIndex, node, { toggleOffOnClick });
      };
      node.onclick = (event) => {
        event.stopPropagation();
        if (node.dataset.pointerSelected === "1") {
          delete node.dataset.pointerSelected;
          return;
        }
        selectClipState(clip.id, event.ctrlKey || event.metaKey, event.shiftKey);
        renderMedia();
        renderTimeline();
        renderSelection();
      };
      node.oncontextmenu = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!state.selectedClips.has(clip.id)) selectClipState(clip.id);
        else state.selectedClip = clip.id;
        renderTimeline();
        renderSelection();
        showContextMenu(event.clientX, event.clientY, clip);
      };
      node.ondragstart = (event) => event.preventDefault();
      node.onpointerenter = () => { state.hoveredClip = clip.id; };
      node.onpointerleave = () => {
        if (state.hoveredClip === clip.id) state.hoveredClip = null;
      };
      for (const handle of node.querySelectorAll(".clip-handle")) {
        handle.addEventListener("pointerdown", (event) => startTrim(event, clip, handle.dataset.edge, trackIndex));
      }
      lane.appendChild(node);
    }
    // Transition markers are wide, explicit cut targets. They select a cut;
    // applying/removing the transition happens in the dedicated panel.
    const sorted = [...visibleTrackClips].sort((a, b) => a.startFrame - b.startFrame);
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (a.startFrame + a.durationFrames === b.startFrame) {
        const cut = { trackIndex, trackType: track.type, frame: b.startFrame, outgoing: a, incoming: b };
        const details = transitionDetailsAtCut(cut);
        const mark = document.createElement("button");
        mark.type = "button";
        mark.className = `transition-mark ${details.active ? "active" : "inactive"} ${state.selectedTransitionCut === cutKey(cut) ? "selected" : ""}`;
        mark.title = details.active
          ? `${details.name} · ${details.durationFrames} frames. Click to select or drop another transition to replace it.`
          : "Cut point · click to select, or drop a transition here";
        mark.setAttribute("aria-label", mark.title);
        mark.style.left = `${b.startFrame * state.pxPerFrame}px`;
        mark.onclick = (event) => {
          event.stopPropagation();
          selectTransitionCut(cut);
        };
        mark.ondragover = (event) => {
          if (!document.body.classList.contains("transition-dragging")) return;
          event.preventDefault();
          event.stopPropagation();
          mark.classList.add("drop-ready");
          if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        };
        mark.ondragleave = () => mark.classList.remove("drop-ready");
        mark.ondrop = (event) => {
          const template = templateFromDropEvent(event);
          if (template?.kind !== "transition") return;
          event.preventDefault();
          event.stopPropagation();
          mark.classList.remove("drop-ready");
          state.selectedTransitionCut = cutKey(cut);
          applyTransitionPreset(template.type, cut, selectedTransitionDurationFrames())
            .then(() => {
              log(`${transitionPreset(template.type)?.name ?? "Transition"} applied at ${formatTimecode(cut.frame, state.timeline.fps)}.`);
              previewTransitionAtCut(cut, selectedTransitionDurationFrames());
            })
            .catch((error) => log(error.message));
        };
        lane.appendChild(mark);
      }
    }
    row.append(label, lane);
    root.appendChild(row);
  });
  appendTimelinePlayheads(root);
  root.scrollLeft = savedScrollLeft;
  root.scrollTop = savedScrollTop;
  scheduleDetailedTimelineThumbnails();
  scheduleAdaptiveWaveforms();
}

export function renderedTimelineTotalFrames() {
  const clipEnd = allTimelineClipLocations().reduce(
    (maximum, { clip }) => Math.max(maximum, Number(clip.startFrame ?? 0) + Number(clip.durationFrames ?? 0)),
    0
  );
  return Math.max(Number(state.timeline?.totalFrames ?? 0), clipEnd, 120);
}

function appendTimelinePlayheads(root) {
  // Keep one synchronized segment inside every lane. A single playhead on the
  // scroll container only covered its viewport and could be painted below the
  // isolated track rows, making the indicator appear to stop at the ruler.
  for (const lane of root.querySelectorAll(".track-lane")) {
    const rulerClass = lane.classList.contains("ruler-lane") ? " ruler-playhead" : "";
    const committed = document.createElement("div");
    committed.className = `playhead-marker timeline-playhead${rulerClass}`;
    committed.style.left = `${state.currentFrame * state.pxPerFrame}px`;
    committed.setAttribute("aria-hidden", "true");
    lane.appendChild(committed);

    const ghost = document.createElement("div");
    ghost.className = `timeline-hover-playhead${rulerClass}`;
    ghost.hidden = true;
    ghost.setAttribute("aria-hidden", "true");
    lane.appendChild(ghost);
  }
}

export function clipVisualHtml(clip, type) {
  if (type === "audio") {
    const wave = state.waveCache.get(clip.mediaRef);
    return wave?.data
      ? `<img class="clip-waveform" data-wave-width="${wave.width ?? 3200}" src="data:${wave.mime};base64,${wave.data}" alt="" />`
      : `<span class="clip-visual-placeholder">${mediaTypeAbbr(type)}</span>`;
  }
  if (type === "video" || type === "image") {
    const thumb = state.thumbCache.get(clip.mediaRef);
    const frames = Array.isArray(thumb?.frames) && thumb.frames.length > 0
      ? thumb.frames
      : thumb?.data
        ? [{ data: thumb.data, mime: thumb.mime }]
        : [];
    if (frames.length > 0) {
      const layout = filmstripTileLayout(clip);
      return `<span class="clip-filmstrip" data-frame-count="${frames.length}" data-tile-window="${layout.windowKey}">${layout.tiles.map((tile) => {
        const frame = nearestFilmstripFrame(frames, tile.sourceSeconds);
        return `<img src="data:${frame.mime};base64,${frame.data}" alt="" style="left:${Math.floor(tile.leftPx)}px;width:${Math.ceil(tile.widthPx) + 1}px" />`;
      }).join("")}</span>`;
    }
  }
  return `<span class="clip-visual-placeholder">${mediaTypeAbbr(type)}</span>`;
}

function renderRuler(root, total) {
  const fps = state.timeline.fps;
  const row = document.createElement("div");
  row.className = "track ruler-row";

  const labelCell = document.createElement("div");
  labelCell.className = "track-label";

  const lane = document.createElement("div");
  lane.className = "track-lane ruler-lane";
  const laneWidth = timelineLaneWidth(root, total);
  row.style.width = `${TIMELINE_TRACK_LABEL_WIDTH + laneWidth}px`;
  lane.style.width = `${laneWidth}px`;
  lane.onclick = (event) => {
    if (event.target !== lane) return;
    seekToFrame(frameFromLaneEvent(event, lane));
  };
  // Tick marks: aim for ~70px between marks
  const framesPerMark = Math.max(1, Math.ceil(70 / state.pxPerFrame));
  const steps = [1, 2, 5, 10, 15, 30, fps, fps * 2, fps * 5, fps * 10, fps * 30, fps * 60];
  const step = steps.find((s) => s >= framesPerMark) ?? steps[steps.length - 1];
  for (let f = 0; f <= total + step; f += step) {
    const mark = document.createElement("div");
    mark.className = "ruler-mark";
    mark.style.left = `${f * state.pxPerFrame}px`;
    mark.innerHTML = `<div class="ruler-mark-line"></div><span class="ruler-mark-label">${formatTimecode(f, fps)}</span>`;
    lane.appendChild(mark);
  }

  row.append(labelCell, lane);
  root.appendChild(row);
}

function linkedAudioVisualHtml(clip) {
  if (!clip) return "";
  const wave = state.waveCache.get(clip.mediaRef);
  const visual = wave?.data
    ? `<img class="av-clip-waveform" data-wave-width="${wave.width ?? 3200}" src="data:${wave.mime};base64,${wave.data}" alt="" />`
    : `<span class="av-clip-waveform-placeholder" aria-hidden="true"></span>`;
  return `<span class="av-audio-strip" title="Linked source audio">${visual}</span>`;
}

export function markNewTimelineClips(ids) {
  const added = ids.filter((id) => findClip(id));
  if (!added.length) return;
  state.newClipIds = new Set(added);
  renderTimeline();
  if (state.newClipAnimationTimer) window.clearTimeout(state.newClipAnimationTimer);
  state.newClipAnimationTimer = window.setTimeout(() => {
    state.newClipIds.clear();
    renderTimeline();
  }, 850);
}

export function revealTimelineClip(clipId) {
  window.requestAnimationFrame(() => {
    const root = $("timeline");
    const node = root?.querySelector(`.clip[data-clip-id="${cssEscape(clipId)}"]`);
    if (!root || !node) return;
    const horizontalPadding = Math.max(60, root.clientWidth * 0.18);
    const lane = node.closest(".track-lane");
    const track = node.closest(".track");
    const desiredLeft = Math.max(0, (lane?.offsetLeft ?? 0) + node.offsetLeft - horizontalPadding);
    const desiredTop = Math.max(0, (track?.offsetTop ?? node.offsetTop) - 28);
    // Immediate positioning cannot be interrupted by the next thumbnail or
    // waveform render, so a freshly added caption is guaranteed to be shown.
    root.scrollTo({ left: desiredLeft, top: desiredTop, behavior: "auto" });
  });
}
