import { tool } from "./api.js";
import { cropAtUi, cropUi, transformUi } from "./clipGeometry.js";
import { clipMediaType, findClip } from "./clips.js";
import { $, cssEscape } from "./dom.js";
import { log } from "./log.js";
import { syncPreviewTransformHandles } from "./previewTransform.js";
import { state } from "./state.js";
import { clamp } from "./util.js";

function previewTypeSupportsCrop(type) {
  return ["video", "text", "lottie", "image"].includes(type);
}

export function syncPreviewCropControl(clip, type = clipMediaType(clip)) {
  const button = $("preview-crop-toggle");
  const supported = Boolean(clip && previewTypeSupportsCrop(type));
  const active = supported && state.cropEditing?.clipId === clip.id;
  button.hidden = !supported;
  button.disabled = !supported;
  button.setAttribute("aria-pressed", String(active));
  button.textContent = active ? "Apply Crop" : "Crop";
  button.title = active
    ? "Apply crop (also applies when you click outside it)"
    : "Crop the selected element";
}

function refreshPreviewCropEditingUi(clip) {
  const layer = clip
    ? $("preview").querySelector(`.preview-layer[data-clip-id="${cssEscape(clip.id)}"]`)
    : null;
  if (layer && clip) {
    delete layer.dataset.geometrySig;
    applyPreviewCropToLayer(layer, cropAtUi(clip, state.currentFrame));
    syncPreviewTransformHandles(layer, clip, state.selectedClips.has(clip.id));
  }
  syncPreviewCropControl(clip, clip ? clipMediaType(clip) : null);
}

function beginPreviewCropEditing(clip) {
  if (!clip || !previewTypeSupportsCrop(clipMediaType(clip))) return;
  const initialCrop = normalizedPreviewCrop(cropAtUi(clip, state.currentFrame));
  state.cropEditing = { clipId: clip.id, initialCrop };
  state.previewCropDrafts.set(clip.id, { ...initialCrop });
  refreshPreviewCropEditingUi(clip);
}

export function cancelPreviewCropEditing() {
  const editing = state.cropEditing;
  if (!editing) return;
  const clip = findClip(editing.clipId);
  state.cropEditing = null;
  state.previewCropDrafts.delete(editing.clipId);
  refreshPreviewCropEditingUi(clip);
}

async function commitPreviewCropEditing() {
  const editing = state.cropEditing;
  if (!editing) return;
  const clip = findClip(editing.clipId);
  const crop = normalizedPreviewCrop(state.previewCropDrafts.get(editing.clipId) ?? editing.initialCrop);
  state.cropEditing = null;
  state.previewCropDrafts.delete(editing.clipId);
  if (!clip) {
    syncPreviewCropControl(null, null);
    return;
  }

  const previousCrop = cropUi(clip);
  const previousCropTrack = clip.keyframes?.crop;
  clip.crop = { ...crop };
  if (clip.keyframes) delete clip.keyframes.crop;
  refreshPreviewCropEditingUi(clip);
  try {
    await tool("set_clip_properties", { clipIds: [clip.id], crop });
  } catch (error) {
    clip.crop = previousCrop;
    if (clip.keyframes && previousCropTrack) clip.keyframes.crop = previousCropTrack;
    refreshPreviewCropEditingUi(clip);
    throw error;
  }
}

async function togglePreviewCropEditingFromUi() {
  const clip = findClip(state.selectedClip);
  if (!clip || !previewTypeSupportsCrop(clipMediaType(clip))) return;
  if (state.cropEditing?.clipId === clip.id) {
    await commitPreviewCropEditing();
    return;
  }
  if (state.cropEditing) await commitPreviewCropEditing();
  beginPreviewCropEditing(clip);
}

export function normalizedPreviewCrop(crop) {
  const left = clamp(Number(crop?.left) || 0, 0, 0.98);
  const right = clamp(Number(crop?.right) || 0, 0, 0.98 - left);
  const top = clamp(Number(crop?.top) || 0, 0, 0.98);
  const bottom = clamp(Number(crop?.bottom) || 0, 0, 0.98 - top);
  return { left, top, right, bottom };
}

function previewCropCss(crop) {
  const value = normalizedPreviewCrop(crop);
  return value.left || value.right || value.top || value.bottom
    ? `inset(${value.top * 100}% ${value.right * 100}% ${value.bottom * 100}% ${value.left * 100}%)`
    : "none";
}

export function applyPreviewCropToLayer(layer, crop) {
  const cropCss = previewCropCss(crop);
  const composite = layer.querySelector(".preview-mask-composite");
  if (composite) composite.style.clipPath = cropCss;
  for (const content of layer.querySelectorAll(".preview-layer-media, .preview-text-layer")) {
    content.style.clipPath = composite && composite.contains(content) ? "none" : cropCss;
  }
  syncPreviewCropFrame(layer, crop);
}

export function syncPreviewCropFrame(layer, crop) {
  if (!layer.classList.contains("selected") || state.cropEditing?.clipId !== layer.dataset.clipId) {
    layer.querySelector(".preview-crop-frame")?.remove();
    return;
  }
  const value = normalizedPreviewCrop(crop);
  let frame = layer.querySelector(".preview-crop-frame");
  if (!frame) {
    frame = document.createElement("span");
    frame.className = "preview-crop-frame";
    layer.appendChild(frame);
  }
  frame.style.inset = `${value.top * 100}% ${value.right * 100}% ${value.bottom * 100}% ${value.left * 100}%`;
  const left = value.left * 100;
  const right = (1 - value.right) * 100;
  const top = value.top * 100;
  const bottom = (1 - value.bottom) * 100;
  const centerX = (left + right) / 2;
  const centerY = (top + bottom) / 2;
  const positions = {
    "crop-left": { left, top: centerY },
    "crop-right": { left: right, top: centerY },
    "crop-top": { left: centerX, top },
    "crop-bottom": { left: centerX, top: bottom }
  };
  for (const [mode, position] of Object.entries(positions)) {
    const handle = layer.querySelector(`[data-transform-handle="${mode}"]`);
    if (!handle) continue;
    handle.style.left = `${position.left}%`;
    handle.style.top = `${position.top}%`;
  }
}

export function syncPreviewSelectionFrame(layer, crop) {
  const cropping = state.cropEditing?.clipId === layer.dataset.clipId;
  const selected = layer.classList.contains("selected");
  const value = normalizedPreviewCrop(crop);
  const hasCrop = value.left > 0 || value.right > 0 || value.top > 0 || value.bottom > 0;
  layer.classList.toggle("cropped-selection", selected && hasCrop && !cropping);
  let frame = layer.querySelector(".preview-selection-frame");
  if (!selected || cropping || !hasCrop) {
    frame?.remove();
    frame = null;
  } else {
    if (!frame) {
      frame = document.createElement("span");
      frame.className = "preview-selection-frame";
      frame.setAttribute("aria-hidden", "true");
      layer.appendChild(frame);
    }
    frame.style.inset = `${value.top * 100}% ${value.right * 100}% ${value.bottom * 100}% ${value.left * 100}%`;
  }
  if (cropping) return;

  const left = value.left * 100;
  const right = (1 - value.right) * 100;
  const top = value.top * 100;
  const bottom = (1 - value.bottom) * 100;
  const centerX = (left + right) / 2;
  const centerY = (top + bottom) / 2;
  const positions = {
    proportional: { left: right, top: bottom },
    "resize-left": { left, top: centerY },
    "resize-right": { left: right, top: centerY },
    "resize-top": { left: centerX, top },
    "resize-bottom": { left: centerX, top: bottom },
    rotate: { left: centerX, top }
  };
  for (const [mode, position] of Object.entries(positions)) {
    const handle = layer.querySelector(`[data-transform-handle="${mode}"]`);
    if (!handle) continue;
    handle.style.left = `${position.left}%`;
    handle.style.top = `${position.top}%`;
  }
}

export function startPreviewLayerCrop(event, clip, layer, edge) {
  if (event.button !== 0) return;
  event.stopPropagation();
  event.preventDefault();
  const stage = layer.closest(".preview-stage");
  if (!stage) return;
  const stageRect = stage.getBoundingClientRect();
  const transform = transformUi(clip);
  const startCrop = normalizedPreviewCrop(cropAtUi(clip, state.currentFrame));
  const startX = event.clientX;
  const startY = event.clientY;
  const angle = (transform.rotation || 0) * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const elementWidth = Math.max(1, transform.width * stageRect.width);
  const elementHeight = Math.max(1, transform.height * stageRect.height);
  let latestCrop = { ...startCrop };
  let moved = false;
  layer.classList.add("cropping");
  layer.dataset.transformMode = `crop-${edge}`;

  const onMove = (moveEvent) => {
    const dx = moveEvent.clientX - startX;
    const dy = moveEvent.clientY - startY;
    let localX = dx * cos + dy * sin;
    let localY = -dx * sin + dy * cos;
    if (transform.flipHorizontal) localX *= -1;
    if (transform.flipVertical) localY *= -1;
    const next = { ...startCrop };
    if (edge === "left") next.left = clamp(startCrop.left + localX / elementWidth, 0, 0.98 - startCrop.right);
    if (edge === "right") next.right = clamp(startCrop.right - localX / elementWidth, 0, 0.98 - startCrop.left);
    if (edge === "top") next.top = clamp(startCrop.top + localY / elementHeight, 0, 0.98 - startCrop.bottom);
    if (edge === "bottom") next.bottom = clamp(startCrop.bottom - localY / elementHeight, 0, 0.98 - startCrop.top);
    latestCrop = normalizedPreviewCrop(next);
    state.previewCropDrafts.set(clip.id, latestCrop);
    applyPreviewCropToLayer(layer, latestCrop);
    moved = moved || Math.hypot(dx, dy) > 2;
    moveEvent.preventDefault();
  };

  const onUp = () => {
    document.removeEventListener("pointermove", onMove);
    layer.classList.remove("cropping");
    delete layer.dataset.transformMode;
    if (!moved) return;
    state.previewCropDrafts.set(clip.id, latestCrop);
    syncPreviewCropControl(clip, clipMediaType(clip));
  };

  document.addEventListener("pointermove", onMove);
  document.addEventListener("pointerup", onUp, { once: true });
}

export function initPreviewCropEditing() {
  document.addEventListener("pointerdown", (event) => {
    const editing = state.cropEditing;
    if (!editing) return;
    const target = event.target;
    if (target instanceof Element && target.closest("#preview-crop-toggle")) return;
    const layer = $("preview").querySelector(`.preview-layer[data-clip-id="${cssEscape(editing.clipId)}"]`);
    if (layer && target instanceof Node && layer.contains(target)) {
      if (target instanceof Element && target.closest(".preview-transform-handle.crop")) return;
      const frameRect = layer.querySelector(".preview-crop-frame")?.getBoundingClientRect();
      const insideCrop = frameRect
        && event.clientX >= frameRect.left
        && event.clientX <= frameRect.right
        && event.clientY >= frameRect.top
        && event.clientY <= frameRect.bottom;
      if (insideCrop) return;
      // Clicking the discarded portion confirms the crop without also starting
      // a move operation on the element underneath that click.
      event.stopPropagation();
    }
    commitPreviewCropEditing().catch((error) => log(error.message));
  }, true);

  $("preview-crop-toggle").onclick = () => togglePreviewCropEditingFromUi().catch((error) => log(error.message));
}
