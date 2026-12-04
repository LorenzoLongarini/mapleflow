import { api } from "./api.js";
import { sourceSecondsForClip } from "./clipGeometry.js";
import { $, escapeHtml } from "./dom.js";
import { log } from "./log.js";
import { renderMaskEditorOverlay, renderModeState } from "./mask.js";
import { releasePreviewAudioElement, syncPreviewAudio } from "./previewAudio.js";
import { directTimelineVideoClip, renderRealtimeTimelinePreview } from "./previewStage.js";
import { validBackgroundColor } from "./settings.js";
import { state } from "./state.js";
import { clamp, formatTimecode } from "./util.js";

export function renderPreviewGrid() {
  const width = Math.max(1, Math.round(Number($("width").value) || Number(state.timeline?.width) || 1920));
  const height = Math.max(1, Math.round(Number($("height").value) || Number(state.timeline?.height) || 1080));
  const preview = $("preview");
  preview.style.setProperty("--timeline-w", String(width));
  preview.style.setProperty("--timeline-h", String(height));
  preview.classList.toggle("grid-visible", state.previewGridVisible);
  const toggle = $("preview-grid-toggle");
  toggle.setAttribute("aria-pressed", String(state.previewGridVisible));
  toggle.textContent = state.previewGridVisible ? "Grid on" : "Grid off";
  toggle.title = state.previewGridVisible ? "Hide the composition grid" : "Show the composition grid";
  const stage = preview.querySelector(".preview-stage");
  if (stage) {
    fitPreviewStage(stage);
    ensurePreviewGridOverlay(stage);
  }
}

/** The monitor canvas is sized from the project canvas, never from the
 * source media's letterboxing. The grid therefore has exactly the same frame
 * as the exported video for every aspect ratio. */
export function fitPreviewStage(stage) {
  const preview = $("preview");
  if (!preview || !stage || !state.timeline) return;
  const width = Math.max(1, Number(state.timeline.width) || 1920);
  const height = Math.max(1, Number(state.timeline.height) || 1080);
  const ratio = width / height;
  const maxWidth = Math.max(80, preview.clientWidth - 32);
  const maxHeight = Math.max(80, preview.clientHeight - 32);
  const stageWidth = Math.min(maxWidth, maxHeight * ratio);
  const stageHeight = stageWidth / ratio;
  stage.style.width = `${Math.floor(stageWidth)}px`;
  stage.style.height = `${Math.floor(stageHeight)}px`;
  stage.style.setProperty("--canvas-px", `${Math.floor(stageWidth) / width}px`);
  stage.style.maxWidth = "none";
  stage.style.maxHeight = "none";
  stage.style.aspectRatio = `${width} / ${height}`;
}

export function initPreviewSizing() {
  if (state.previewResizeObserver || typeof ResizeObserver === "undefined") return;
  state.previewResizeObserver = new ResizeObserver(() => {
    const stage = $("preview").querySelector(".preview-stage");
    if (stage) {
      fitPreviewStage(stage);
      renderMaskEditorOverlay();
    }
  });
  state.previewResizeObserver.observe($("preview"));
}

export function ensurePreviewGridOverlay(stage) {
  let overlay = stage.querySelector(":scope > .preview-grid-overlay");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.className = "preview-grid-overlay";
    overlay.setAttribute("aria-hidden", "true");
    stage.appendChild(overlay);
  } else if (overlay !== stage.lastElementChild) {
    stage.appendChild(overlay);
  }
  return overlay;
}

export function schedulePreviewFrame(frame, immediate = false) {
  state.pendingPreviewFrame = frame;
  if (state.previewTimer) window.clearTimeout(state.previewTimer);
  const now = performance.now();
  const targetInterval = 1000 / Math.min(30, Math.max(1, state.timeline?.fps ?? 30));
  const delay = immediate ? 0 : Math.max(0, targetInterval - (now - state.lastPreviewAt));
  state.previewTimer = window.setTimeout(() => {
    state.previewTimer = null;
    flushPreviewQueue().catch((error) => log(error.message));
  }, delay);
}

async function flushPreviewQueue() {
  if (state.previewBusy) return;
  state.previewBusy = true;
  try {
    const nextFrame = state.pendingPreviewFrame;
    state.pendingPreviewFrame = null;
    if (nextFrame !== null) {
      state.lastPreviewAt = performance.now();
      await renderPreviewFrame(nextFrame);
    }
  } finally {
    state.previewBusy = false;
  }
  if (state.pendingPreviewFrame !== null) schedulePreviewFrame(state.pendingPreviewFrame);
}

function setPreviewHtml(html) {
  clearPreviewContent();
  $("preview").innerHTML = html;
  renderModeState();
  window.requestAnimationFrame(renderMaskEditorOverlay);
  window.setTimeout(renderMaskEditorOverlay, 100);
}

function setCanvasPreviewHtml(html) {
  const width = Math.max(1, Number(state.timeline?.width) || 1920);
  const height = Math.max(1, Number(state.timeline?.height) || 1080);
  setPreviewHtml(`<div class="preview-stage" style="aspect-ratio:${width} / ${height};background:${validBackgroundColor(state.timeline?.backgroundColor)}">${html}</div>`);
  const stage = $("preview").querySelector(".preview-stage");
  if (stage) {
    fitPreviewStage(stage);
    ensurePreviewGridOverlay(stage);
  }
  return stage;
}

export function clearPreviewContent() {
  stopPreviewMedia({ release: true });
  $("preview").innerHTML = "";
  state.previewStageSignature = null;
  renderModeState();
  window.requestAnimationFrame(renderMaskEditorOverlay);
}

export function stopPreviewMedia(options = {}) {
  const release = Boolean(options.release);
  state.previewPlaybackVersion += 1;
  const preview = $("preview");
  for (const media of preview.querySelectorAll("video, audio")) {
    if (media.tagName === "AUDIO" && release) releasePreviewAudioElement(media);
    else try { media.pause(); } catch { /* Ignore stale media elements. */ }
    media.autoplay = false;
    media.onloadedmetadata = null;
    media.onloadeddata = null;
    media.oncanplay = null;
    if (release) {
      try {
        media.removeAttribute("src");
        media.load();
      } catch { /* Ignore release errors from detached media. */ }
    }
  }
  for (const layer of preview.querySelectorAll(".preview-layer")) {
    const animation = layer._mapleFlowLottie?.animation;
    if (!animation) continue;
    try { animation.pause?.(); } catch { /* Ignore stale lottie handles. */ }
    if (release) {
      try { animation.destroy?.(); } catch { /* Ignore stale lottie handles. */ }
      delete layer._mapleFlowLottie;
    }
  }
}

export async function renderPreviewFrame(frame) {
  const token = ++state.previewToken;
  if (renderRealtimeTimelinePreview(frame)) return;
  const directClip = directTimelineVideoClip(frame);
  if (directClip && renderDirectTimelineVideo(directClip, frame)) return;
  setPreviewHtml(`<div class="preview-card"><div>Rendering frame ${frame}<div class="meta">${formatTimecode(frame, state.timeline.fps)}</div></div></div>`);
  try {
    const rendered = await api("/api/tools/render_preview_frame", {
      method: "POST",
      body: JSON.stringify({ frame })
    });
    if (token !== state.previewToken) return;
    const image = rendered.image;
    const mimeType = image?.mediaType || image?.mimeType;
  if (image?.base64 && mimeType) {
    setCanvasPreviewHtml(`<img class="preview-image" src="data:${mimeType};base64,${image.base64}" alt="" />`);
    $("preview").querySelector(".preview-image")?.addEventListener("load", renderMaskEditorOverlay, { once: true });
    syncPreviewAudio(frame);
    return;
  }
    showPreviewError(`No preview image for frame ${frame}.`);
  } catch (error) {
    if (token !== state.previewToken) return;
    if (directClip && renderDirectTimelineVideo(directClip, frame)) return;
    showPreviewError(error.message || "Unable to render preview frame.");
    log(`preview: ${error.message || error}`);
  }
}

export async function previewMedia(item) {
  setPreviewHtml(`<div class="preview-card"><div>${escapeHtml(item.name)}<div class="meta">${item.type} - ${item.id}</div></div></div>`);

  if (item.type === "video") {
    renderVideoElement(`/api/media/${encodeURIComponent(item.id)}/raw`, { controls: true, autoplay: false });
    return;
  }

  if (item.type === "image") {
    setCanvasPreviewHtml(`<img class="preview-image" src="/api/media/${encodeURIComponent(item.id)}/raw" alt="" />`);
    return;
  }

  if (item.type === "text") {
    const segments = Array.isArray(item.transcriptSegments) ? item.transcriptSegments : [];
    const currentSeconds = state.currentFrame / Math.max(1, state.timeline?.fps ?? 30);
    const active = segments.find((segment) =>
      currentSeconds >= Number(segment.start ?? 0) && currentSeconds < Number(segment.end ?? segment.start ?? 0)
    ) ?? segments[0];
    const content = String(active?.text ?? item.name ?? "Subtitles").trim();
    setCanvasPreviewHtml(`<div class="preview-generated-caption">${escapeHtml(content)}</div>`);
    return;
  }

  if (item.type === "lottie" && typeof window.lottie !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.className = "preview-image";
    canvas.width = 512; canvas.height = 512;
    canvas.style.cssText = "width:100%;height:100%;object-fit:contain;background:#000";
    clearPreviewContent();
    const stage = document.createElement("div");
    stage.className = "preview-stage";
    stage.style.aspectRatio = `${state.timeline.width} / ${state.timeline.height}`;
    stage.appendChild(canvas);
    $("preview").appendChild(stage);
    fitPreviewStage(stage);
    ensurePreviewGridOverlay(stage);
    try {
      const resp = await fetch(`/api/media/${item.id}/raw`);
      const animData = await resp.json();
      window.lottie.loadAnimation({ renderer: "canvas", loop: true, autoplay: true, animationData: animData, rendererSettings: { context: canvas.getContext("2d"), clearCanvas: true } });
    } catch (e) { log(`Lottie preview: ${e.message}`); }
    return;
  }

  try {
    const inspected = await api("/api/tools/inspect_media", {
      method: "POST",
      body: JSON.stringify({ mediaRef: item.id, maxFrames: 1 })
    });
    const frame = Array.isArray(inspected.visual) ? inspected.visual[0] : null;
    const mimeType = frame?.mediaType || frame?.mimeType;
    if (frame?.base64 && mimeType) {
      setPreviewHtml(`<img class="preview-image" src="data:${mimeType};base64,${frame.base64}" alt="" />`);
    } else if (inspected.waveform?.base64) {
      const waveformMime = inspected.waveform.mediaType || inspected.waveform.mimeType;
      setPreviewHtml(`<img class="preview-image waveform" src="data:${waveformMime};base64,${inspected.waveform.base64}" alt="" />`);
    }
  } catch (error) {
    showPreviewError(error.message || "Unable to inspect media.");
    log(`preview media: ${error.message || error}`);
  }
}

function renderDirectTimelineVideo(clip, frame) {
  const media = state.media?.entries.find((item) => item.id === clip.mediaRef);
  if (!media || media.type !== "video") return false;
  const targetSeconds = sourceSecondsForClip(clip, frame);
  const video = renderVideoElement(`/api/media/${encodeURIComponent(media.id)}/raw`, {
    controls: false,
    autoplay: state.playing,
    clipId: clip.id,
    startSeconds: targetSeconds,
    preload: "auto",
    muted: true,
    volume: 0
  });
  video.playbackRate = Math.max(0.05, clip.speed ?? 1);
  const sync = () => {
    if (!state.playing || Math.abs(video.currentTime - targetSeconds) > 0.3) {
      try { video.currentTime = targetSeconds; } catch { /* Metadata may not be ready yet. */ }
    }
    if (state.playing) playPreviewMedia(video);
    else video.pause();
  };
  if (video.readyState >= 1) sync();
  video.onloadedmetadata = sync;
  video.onloadeddata = sync;
  video.oncanplay = sync;
  syncPreviewAudio(frame);
  return true;
}

function renderVideoElement(src, options = {}) {
  let video = $("preview").querySelector("video.preview-video");
  if (!video || video.dataset.src !== src || video.dataset.clipId !== (options.clipId ?? "")) {
    video = document.createElement("video");
    video.className = "preview-image preview-video";
    video.dataset.src = src;
    video.dataset.clipId = options.clipId ?? "";
    video.src = src;
    video.controls = options.controls ?? true;
    video.playsInline = true;
    video.disablePictureInPicture = true;
    video.preload = options.preload ?? "auto";
    try { video.currentTime = Math.max(0, options.startSeconds ?? 0); } catch { /* Retry after metadata loads. */ }
    clearPreviewContent();
    const stage = document.createElement("div");
    stage.className = "preview-stage";
    stage.style.aspectRatio = `${state.timeline?.width ?? 1920} / ${state.timeline?.height ?? 1080}`;
    stage.appendChild(video);
    $("preview").appendChild(stage);
    fitPreviewStage(stage);
    ensurePreviewGridOverlay(stage);
  }
  video.autoplay = Boolean(options.autoplay);
  video.muted = Boolean(options.muted ?? false);
  video.volume = clamp(Number(options.volume ?? 1), 0, 1);
  return video;
}

export function playPreviewMedia(media) {
  state.previewAudioContext?.resume?.().catch(() => {});
  const version = state.previewPlaybackVersion;
  const promise = media.play();
  if (promise?.then) {
    promise
      .then(() => {
        if (!state.playing || state.previewPlaybackVersion !== version || !document.body.contains(media)) {
          try { media.pause(); } catch { /* Ignore stale media elements. */ }
        }
      })
      .catch(() => {});
  }
}

function showPreviewError(message) {
  setPreviewHtml(`<div class="preview-card preview-error"><div>Preview unavailable<div class="meta">${escapeHtml(message)}</div></div></div>`);
}

export function initPreviewGrid() {
  $("preview-grid-toggle").onclick = () => {
    state.previewGridVisible = !state.previewGridVisible;
    renderPreviewGrid();
  };
}
