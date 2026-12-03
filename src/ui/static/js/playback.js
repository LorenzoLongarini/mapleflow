import { $ } from "./dom.js";
import { log } from "./log.js";
import { renderModeState } from "./mask.js";
import { renderPreviewFrame, schedulePreviewFrame, stopPreviewMedia } from "./preview.js";
import { renderRealtimeTimelinePreview } from "./previewStage.js";
import { reloadTimelinePreviewMedia, scheduleVideoPreviewProxyPreparation } from "./proxies.js";
import { state } from "./state.js";
import { formatTimecode } from "./util.js";

export function renderTransport() {
  const maxFrame = Math.max(0, state.timeline.totalFrames - 1);
  $("frame-scrub").max = String(maxFrame);
  $("frame-scrub").value = String(state.currentFrame);
  $("current-frame").max = String(maxFrame);
  $("current-frame").value = String(state.currentFrame);
  $("timecode").textContent = formatTimecode(state.currentFrame, state.timeline.fps);
  $("play").textContent = state.playing ? "Pause" : "Play";
  $("snap-toggle").textContent = state.snap ? "Snap On" : "Snap Off";
  $("snap-toggle").classList.toggle("active", state.snap);
  $("magnet-toggle").textContent = state.magnet ? "Magnet On" : "Magnet Off";
  $("magnet-toggle").classList.toggle("active", state.magnet);
  for (const button of document.querySelectorAll("[data-trim-mode]")) {
    button.classList.toggle("active", button.dataset.trimMode === state.trimMode);
  }
  renderModeState();
}

function renderPlaybackPosition() {
  $("frame-scrub").value = String(state.currentFrame);
  $("current-frame").value = String(state.currentFrame);
  $("timecode").textContent = formatTimecode(state.currentFrame, state.timeline.fps);
}

export function setCurrentFrame(frame) {
  const maxFrame = Math.max(0, state.timeline.totalFrames - 1);
  const nextFrame = Math.max(0, Math.min(maxFrame, Math.floor(frame)));
  const changed = nextFrame !== state.currentFrame;
  state.currentFrame = nextFrame;
  if (state.playing) renderPlaybackPosition();
  else renderTransport();
  // Only move the playhead markers: rebuilding the timeline DOM here would
  // run 30x/s during playback and stall the preview.
  updatePlayheadMarkers();
  if (state.playing && !changed) return;
  if (state.playing && renderRealtimeTimelinePreview(state.currentFrame)) return;
  schedulePreviewFrame(state.currentFrame);
}

function updatePlayheadMarkers() {
  for (const marker of document.querySelectorAll(".playhead-marker")) {
    marker.style.left = `${state.currentFrame * state.pxPerFrame}px`;
  }
}

export function seekToFrame(frame) {
  if (state.playing) {
    const maxFrame = Math.max(0, state.timeline.totalFrames - 1);
    state.playbackAnchorFrame = Math.max(0, Math.min(maxFrame, Math.floor(frame)));
    state.playbackAnchorTime = performance.now();
  }
  setCurrentFrame(frame);
  if (state.playing) schedulePreviewFrame(state.currentFrame, true);
}

export function togglePlayback() {
  if (state.playing) {
    stopPlayback();
    return;
  }
  state.playing = true;
  state.playbackAnchorFrame = state.currentFrame;
  state.playbackAnchorTime = performance.now();
  state.previewAudioContext?.resume?.().catch(() => {});
  renderTransport();
  renderPreviewFrame(state.currentFrame).catch((error) => log(error.message));
  // requestAnimationFrame keeps the editor clock aligned with Chromium's
  // compositor and avoids interval bursts when several media lanes decode.
  const tick = (now) => {
    if (!state.playing) return;
    const maxFrame = Math.max(0, state.timeline.totalFrames - 1);
    const elapsedSeconds = (now - state.playbackAnchorTime) / 1000;
    const frame = state.playbackAnchorFrame + Math.floor(elapsedSeconds * Math.max(1, state.timeline.fps));
    if (state.previewStopFrame !== null && frame >= state.previewStopFrame) {
      setCurrentFrame(Math.min(maxFrame, state.previewStopFrame));
      stopPlayback();
      return;
    }
    if (frame >= maxFrame) {
      setCurrentFrame(maxFrame);
      stopPlayback();
      return;
    }
    setCurrentFrame(frame);
    state.playTimer = window.requestAnimationFrame(tick);
  };
  state.playTimer = window.requestAnimationFrame(tick);
}

function stopPlayback() {
  state.playing = false;
  state.previewStopFrame = null;
  if (state.playTimer) window.cancelAnimationFrame(state.playTimer);
  state.playTimer = null;
  stopPreviewMedia();
  renderTransport();
  if (state.videoProxyRefreshNeeded) {
    state.videoProxyRefreshNeeded = false;
    reloadTimelinePreviewMedia();
  }
  scheduleVideoPreviewProxyPreparation(350);
}

export function previewTransitionAtCut(cut, frames) {
  if (!cut) return;
  if (state.playing) stopPlayback();
  const windowFrames = Math.max(Math.round((state.timeline?.fps ?? 30) * 0.35), Math.round(frames));
  const start = Math.max(0, cut.frame - windowFrames);
  const end = Math.min(Math.max(0, state.timeline.totalFrames - 1), cut.frame + windowFrames);
  setCurrentFrame(start);
  state.previewStopFrame = end;
  togglePlayback();
}

export function initTransport() {
  $("play").onclick = togglePlayback;

  $("frame-scrub").oninput = () => {
    seekToFrame(Number($("frame-scrub").value));
  };
  $("current-frame").onchange = () => {
    seekToFrame(Number($("current-frame").value));
  };

  $("snap-toggle").onclick = () => {
    state.snap = !state.snap;
    renderTransport();
  };
  $("magnet-toggle").onclick = () => {
    state.magnet = !state.magnet;
    renderTransport();
  };
}
