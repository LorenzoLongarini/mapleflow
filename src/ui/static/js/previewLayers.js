import {
  cropAtUi,
  opacityAtUi,
  renderBoxUi,
  sourceSecondsForClip,
  transformAtUi
} from "./clipGeometry.js";
import { clipMediaType, findClip } from "./clips.js";
import { cssFilterForEffects } from "./effects.js";
import { log } from "./log.js";
import {
  editableMaskPointsForClip,
  manualBackgroundMaskEffect,
  updateRealtimeMaskClipPath
} from "./mask.js";
import { playPreviewMedia } from "./preview.js";
import { applyPreviewCropToLayer } from "./previewCrop.js";
import { renderRealtimeTimelinePreview } from "./previewStage.js";
import {
  previewTransformCss,
  startPreviewLayerDrag,
  syncPreviewTransformHandles
} from "./previewTransform.js";
import { state } from "./state.js";
import { textStyleUi } from "./text.js";
import { applyFontCss, canvasPx, clamp, rgbaCss, roundUi } from "./util.js";

export function canReusePreviewLayer(layer, nextClip, nextTrackIndex) {
  if (clipMediaType(nextClip) !== "video" || Number(layer.dataset.trackIndex) !== nextTrackIndex) return false;
  const previousClip = findClip(layer.dataset.clipId);
  if (!previousClip || clipMediaType(previousClip) !== "video" || previousClip.mediaRef !== nextClip.mediaRef) return false;
  const earlier = previousClip.startFrame <= nextClip.startFrame ? previousClip : nextClip;
  const later = earlier === previousClip ? nextClip : previousClip;
  if (earlier.startFrame + earlier.durationFrames !== later.startFrame) return false;
  if (Math.abs((earlier.speed ?? 1) - (later.speed ?? 1)) > 0.0001) return false;
  const expectedTrim = (earlier.trimStartFrame ?? 0) + earlier.durationFrames * (earlier.speed ?? 1);
  return Math.abs(expectedTrim - (later.trimStartFrame ?? 0)) < 0.01;
}

export function releasePreviewLayer(layer) {
  for (const media of layer.querySelectorAll("video, audio")) {
    try { media.pause(); } catch { /* Ignore stale media elements. */ }
    media.onloadedmetadata = null;
    media.onloadeddata = null;
    media.oncanplay = null;
    try {
      media.removeAttribute("src");
      media.load();
    } catch { /* Ignore release errors from detached media. */ }
  }
  const animation = layer._mapleFlowLottie?.animation;
  if (animation) {
    try { animation.destroy?.(); } catch { /* Ignore stale lottie handles. */ }
    delete layer._mapleFlowLottie;
  }
}

export function createPreviewLayer(clip, trackIndex) {
  const type = clipMediaType(clip);
  const layer = document.createElement("div");
  layer.className = `preview-layer ${type}`;
  layer.dataset.clipId = clip.id;
  layer.dataset.mediaRef = clip.mediaRef ?? "";
  layer.dataset.trackIndex = String(trackIndex);

  if (type === "text") {
    const text = document.createElement("div");
    text.className = "preview-text-layer";
    text.textContent = clip.textContent ?? "";
    layer.appendChild(text);
    return layer;
  }

  const src = previewLayerMediaSrc(clip);
  if (type === "lottie") {
    const canvas = document.createElement("canvas");
    canvas.className = "preview-layer-media";
    const box = renderBoxUi(clip, state.currentFrame);
    const previewScale = Math.min(
      1,
      1280 / Math.max(1, state.timeline?.width ?? 1920),
      720 / Math.max(1, state.timeline?.height ?? 1080)
    );
    canvas.width = Math.round(clamp(box.width * previewScale, 96, 1280));
    canvas.height = Math.round(clamp(box.height * previewScale, 96, 720));
    layer.appendChild(canvas);
    initPreviewLottieLayer(layer, canvas, src, clip).catch((error) => log(`lottie preview: ${error.message || error}`));
    return layer;
  }
  ensurePreviewLayerMedia(layer, clip);
  return layer;
}

export function updatePreviewLayer(layer, clip, frame) {
  ensurePreviewLayerMedia(layer, clip);
  const box = renderBoxUi(clip, frame);
  const opacity = opacityAtUi(clip, frame);
  const transformCss = previewTransformCss(transformAtUi(clip, frame));
  const filter = cssFilterForEffects(clip);
  const crop = cropAtUi(clip, frame);
  const cropCss = crop.left || crop.right || crop.top || crop.bottom
    ? `inset(${crop.top * 100}% ${crop.right * 100}% ${crop.bottom * 100}% ${crop.left * 100}%)`
    : "none";
  // Skip style writes when nothing changed: static clips then cost nothing
  // per preview tick, which keeps busy timelines smooth.
  const geometrySig = [box.x, box.y, box.width, box.height, roundUi(opacity), transformCss, filter, cropCss].join("|");
  if (layer.dataset.geometrySig !== geometrySig) {
    layer.dataset.geometrySig = geometrySig;
    layer.style.left = `${(box.x / state.timeline.width) * 100}%`;
    layer.style.top = `${(box.y / state.timeline.height) * 100}%`;
    layer.style.width = `${(box.width / state.timeline.width) * 100}%`;
    layer.style.height = `${(box.height / state.timeline.height) * 100}%`;
    layer.style.opacity = String(opacity);
    layer.style.transform = transformCss;
    layer.style.filter = filter;
    applyPreviewCropToLayer(layer, crop);
  }
  updateRealtimeMaskClipPath(clip);

  const layerType = clipMediaType(clip);
  if (layerType === "text") {
    updatePreviewTextLayer(layer.querySelector(".preview-text-layer"), clip);
  }
  // Visual clips are directly manipulable in the
  // preview: drag to move, corner handle to resize.
  if (["video", "text", "lottie", "image"].includes(layerType)) {
    const selected = state.selectedClips.has(clip.id);
    layer.classList.toggle("selected", selected);
    layer.onpointerdown = (event) => startPreviewLayerDrag(event, clip, layer);
    syncPreviewTransformHandles(layer, clip, selected);
  } else {
    layer.onpointerdown = null;
    layer.classList.remove("selected");
    layer.querySelectorAll(".preview-transform-handle").forEach((handle) => handle.remove());
  }
  if (layerType === "text") return;

  if (layerType === "lottie") {
    syncPreviewLottieLayer(layer, clip, frame);
    return;
  }

  const videos = [...layer.querySelectorAll("video")];
  if (videos.length === 0) return;
  const targetSeconds = sourceSecondsForClip(clip, frame);
  const syncVideo = (video) => {
    // A generous drift window while playing: re-seeking every tick makes
    // effect-heavy previews (mask blur uses two videos) stutter and desync.
    if (video.readyState >= 1 && (!state.playing || Math.abs(video.currentTime - targetSeconds) > 0.3)) {
      try { video.currentTime = targetSeconds; } catch { /* Metadata may not be ready yet. */ }
    }
    video.playbackRate = Math.max(0.05, clip.speed ?? 1);
    // Audio is mixed from the timeline's real audio clips by syncPreviewAudio.
    // Keeping visual elements muted prevents overlays and mask duplicates from
    // playing the same source a second time.
    video.muted = true;
    video.volume = 0;
    if (state.playing) {
      if (video.paused) playPreviewMedia(video);
    } else if (!video.paused) video.pause();
  };
  for (const video of videos) {
    if (video.readyState >= 1) syncVideo(video);
    if (video.dataset.clockBinding !== clip.id) {
      video.dataset.clockBinding = clip.id;
      video.onloadedmetadata = () => renderRealtimeTimelinePreview(state.currentFrame);
      video.oncanplay = () => {
        if (state.playing && video.paused) playPreviewMedia(video);
      };
    }
  }
}

export function ensurePreviewLayerMedia(layer, clip) {
  const type = clipMediaType(clip);
  if (!["video", "image"].includes(type)) return;
  const effect = manualBackgroundMaskEffect(clip);
  const mode = effect && editableMaskPointsForClip(clip).length >= 3 ? "mask" : "plain";
  if (layer.dataset.previewMode === mode) return;
  layer.dataset.previewMode = mode;
  delete layer.dataset.geometrySig;
  delete layer.dataset.maskSig;
  releasePreviewLayer(layer);
  layer.innerHTML = "";
  const src = previewLayerMediaSrc(clip);
  if (mode === "mask") {
    const composite = document.createElement("div");
    composite.className = "preview-mask-composite";
    composite.appendChild(createPreviewMediaElement(type, src, "preview-layer-media preview-mask-bg"));
    composite.appendChild(createPreviewMediaElement(type, src, "preview-layer-media preview-mask-fg"));
    layer.appendChild(composite);
    armPreviewLayerReadiness(layer);
    updateRealtimeMaskClipPath(clip);
    applyPreviewCropToLayer(layer, cropAtUi(clip, state.currentFrame));
    return;
  }
  layer.appendChild(createPreviewMediaElement(type, src, "preview-layer-media"));
  armPreviewLayerReadiness(layer);
  applyPreviewCropToLayer(layer, cropAtUi(clip, state.currentFrame));
}

function previewLayerMediaSrc(clip) {
  const media = state.media?.entries.find((item) => item.id === clip.mediaRef);
  const id = encodeURIComponent(media?.id ?? clip.mediaRef);
  if (clipMediaType(clip) === "video") {
    const revision = encodeURIComponent(media?.proxyRelativePath ?? "source");
    return `/api/media/${id}/preview?v=${revision}`;
  }
  return `/api/media/${id}/raw`;
}

function armPreviewLayerReadiness(layer) {
  const media = [...layer.querySelectorAll("video, img")];
  if (media.length === 0) return;
  const ready = () => media.every((item) => item.tagName === "IMG" ? item.complete : item.readyState >= 2);
  const reveal = () => {
    if (!ready()) return;
    layer.classList.remove("pending-media");
    const stage = layer.closest(".preview-stage");
    if (!stage) return;
    for (const stale of [...stage.querySelectorAll(".preview-layer.preview-stale")]) {
      releasePreviewLayer(stale);
      stale.remove();
    }
  };
  if (ready()) {
    reveal();
    return;
  }
  layer.classList.add("pending-media");
  for (const item of media) {
    item.addEventListener(item.tagName === "IMG" ? "load" : "loadeddata", reveal, { once: true });
    item.addEventListener("error", () => layer.classList.remove("pending-media"), { once: true });
  }
}

function createPreviewMediaElement(type, src, className) {
  if (type === "video") {
    const video = document.createElement("video");
    video.className = className;
    video.src = src;
    video.playsInline = true;
    video.preload = "auto";
    video.disablePictureInPicture = true;
    video.controls = false;
    return video;
  }
  const image = document.createElement("img");
  image.className = className;
  image.src = src;
  image.alt = "";
  image.draggable = false;
  return image;
}

async function initPreviewLottieLayer(layer, canvas, src, clip) {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const animationData = await response.json();
  const frameRate = Number(animationData.fr ?? 30);
  const inFrame = Number(animationData.ip ?? 0);
  const outFrame = Number(animationData.op ?? Math.max(inFrame + 1, frameRate));
  const animation = window.lottie.loadAnimation({
    renderer: "canvas",
    loop: false,
    autoplay: false,
    animationData,
    rendererSettings: {
      context: canvas.getContext("2d"),
      clearCanvas: true
    }
  });
  layer._mapleFlowLottie = { animation, frameRate, inFrame, outFrame };
  animation.addEventListener?.("DOMLoaded", () => syncPreviewLottieLayer(layer, clip, state.currentFrame));
  animation.addEventListener?.("data_ready", () => syncPreviewLottieLayer(layer, clip, state.currentFrame));
  syncPreviewLottieLayer(layer, clip, state.currentFrame);
}

function syncPreviewLottieLayer(layer, clip, frame) {
  const handle = layer._mapleFlowLottie;
  if (!handle?.animation) return;
  const sourceSeconds = sourceSecondsForClip(clip, frame);
  const targetFrame = clamp(handle.inFrame + sourceSeconds * handle.frameRate, handle.inFrame, Math.max(handle.inFrame, handle.outFrame - 1));
  handle.animation.goToAndStop(targetFrame, true);
}

function updatePreviewTextLayer(text, clip) {
  if (!text) return;
  const style = textStyleUi(clip);
  const content = clip.textContent ?? "";
  const signature = JSON.stringify([content, style]);
  if (text.dataset.styleSignature === signature) return;
  text.dataset.styleSignature = signature;
  text.textContent = content;
  applyFontCss(text, style.fontName);
  text.style.fontSize = canvasPx(Math.max(6, style.fontSize * style.fontScale));
  text.style.color = rgbaCss(style.color);
  text.style.textAlign = style.alignment;
  text.style.justifyContent = style.alignment === "left" ? "flex-start" : style.alignment === "right" ? "flex-end" : "center";
  text.style.textShadow = style.shadow.enabled
    ? `${canvasPx(style.shadow.offsetX)} ${canvasPx(style.shadow.offsetY)} ${canvasPx(style.shadow.blur)} ${rgbaCss(style.shadow.color)}`
    : "none";
  // A box hugs the text, as the export draws it, instead of filling the whole layer.
  const boxed = style.background.enabled;
  text.classList.toggle("boxed", boxed);
  text.parentElement?.classList.toggle("has-text-box", boxed);
  if (text.parentElement) text.parentElement.dataset.textAlign = style.alignment;
  text.style.background = boxed ? rgbaCss(style.background.color) : "transparent";
  text.style.padding = boxed ? `${canvasPx(style.background.paddingY)} ${canvasPx(style.background.paddingX)}` : "";
  text.style.borderRadius = boxed ? canvasPx(style.background.radius) : "";
  // The export outlines the letters two canvas pixels wide. A CSS stroke is
  // centred on the edge of each letter, so it is twice as wide and painted
  // under the fill.
  text.style.webkitTextStroke = style.border.enabled ? `${canvasPx(4)} ${rgbaCss(style.border.color)}` : "0";
  text.style.paintOrder = "stroke fill";
}
