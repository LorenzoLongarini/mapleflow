import { $ } from "./dom.js";
import { snapFrame } from "./snapping.js";
import { state } from "./state.js";
import { refreshTimelineFilmstrips, scheduleDetailedTimelineThumbnails } from "./thumbnails.js";
import {
  renderedTimelineTotalFrames,
  renderTimeline,
  timelineFitLaneWidth,
  timelinePlayheadLeft
} from "./timeline.js";
import { clamp, formatTimecode } from "./util.js";

export function frameFromTimelineEvent(event, root, options = {}) {
  const lane = root.querySelector(".track-lane:not(.ruler-lane)") ?? root.querySelector(".ruler-lane");
  return frameFromLaneEvent(event, lane ?? root, options);
}

export function frameFromLaneEvent(event, lane, options = {}) {
  const rect = lane.getBoundingClientRect();
  const frame = Math.max(0, Math.round((event.clientX - rect.left) / state.pxPerFrame));
  return options.snap ? snapFrame(frame) : frame;
}

function updateTimelineHoverPlayhead(event) {
  const root = $("timeline");
  const target = event.target instanceof Element ? event.target : null;
  const lane = target?.closest(".track-lane");
  const ghosts = root?.querySelectorAll(".timeline-hover-playhead");
  if (!root || !lane || !root.contains(lane) || !ghosts?.length) return hideTimelineHoverPlayhead();
  const maxFrame = Math.max(0, (state.timeline?.totalFrames ?? 1) - 1);
  const frame = clamp(frameFromLaneEvent(event, lane), 0, maxFrame);
  for (const ghost of ghosts) {
    ghost.hidden = false;
    ghost.style.left = `${frame * state.pxPerFrame}px`;
    ghost.dataset.time = formatTimecode(frame, state.timeline?.fps ?? 30);
  }
}

function hideTimelineHoverPlayhead() {
  for (const ghost of $("timeline")?.querySelectorAll(".timeline-hover-playhead") ?? []) {
    ghost.hidden = true;
  }
}

function setTimelineZoom(value) {
  const timeline = $("timeline");
  const bounds = timelineZoomBounds(timeline);
  state.zoom = clamp(value, bounds.min, bounds.max);
  renderTimeline();
  if (state.zoom <= bounds.fit * 1.0001) {
    timeline.scrollLeft = 0;
    return;
  }
  const playheadX = timelinePlayheadLeft(state.currentFrame);
  timeline.scrollLeft = Math.max(0, playheadX - timeline.clientWidth / 2);
}

export function timelineZoomBounds(root = $("timeline")) {
  const total = renderedTimelineTotalFrames();
  const fitWidth = root ? timelineFitLaneWidth(root) : 120;
  const fitPxPerFrame = Math.max(0.001, Math.min(12, fitWidth / total));
  const base = Number.isFinite(state.timelineBasePxPerFrame) && state.timelineBasePxPerFrame > 0
    ? state.timelineBasePxPerFrame
    : fitPxPerFrame;
  const fit = Math.min(1, fitPxPerFrame / base);
  return {
    // A true bird's-eye view: the complete edit can shrink to roughly 1/40
    // of the lane instead of zoom-out stopping as soon as everything fits.
    min: Math.max(0.000001, fit / 40),
    fit,
    max: Math.max(1, 160 / base)
  };
}

export function formatTimelineZoom(value) {
  const percent = value * 100;
  if (percent >= 10) return `${Math.round(percent)}%`;
  if (percent >= 1) return `${percent.toFixed(1)}%`;
  return `${percent.toFixed(2)}%`;
}

// Filmstrip tiles are materialized only near the viewport: scrolling must
// rebuild the visible window and fetch any frames it still misses.
let filmstripScrollTimer = null;

export function initTimelineViewport() {
  $("timeline").addEventListener("scroll", () => {
    hideTimelineHoverPlayhead();
    if (filmstripScrollTimer) window.clearTimeout(filmstripScrollTimer);
    filmstripScrollTimer = window.setTimeout(() => {
      filmstripScrollTimer = null;
      refreshTimelineFilmstrips();
      scheduleDetailedTimelineThumbnails();
    }, 120);
  }, { passive: true });
  $("timeline").addEventListener("pointermove", updateTimelineHoverPlayhead, { passive: true });
  $("timeline").addEventListener("pointerleave", hideTimelineHoverPlayhead, { passive: true });

  $("zoom-out").onclick = () => setTimelineZoom(state.zoom / 2.2);
  $("zoom-in").onclick = () => setTimelineZoom(state.zoom * 1.8);
  $("zoom-fit").onclick = () => setTimelineZoom(timelineZoomBounds().fit);
  $("timeline").addEventListener("wheel", (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    setTimelineZoom(state.zoom * (event.deltaY < 0 ? 1.25 : 1 / 1.25));
  }, { passive: false });
}
