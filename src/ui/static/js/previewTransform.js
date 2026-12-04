import { tool } from "./api.js";
import { cropAtUi, transformUi } from "./clipGeometry.js";
import { clipMediaType } from "./clips.js";
import { $, escapeHtml } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { renderMedia } from "./mediaLibrary.js";
import {
  normalizedPreviewCrop,
  startPreviewLayerCrop,
  syncPreviewCropFrame,
  syncPreviewSelectionFrame
} from "./previewCrop.js";
import { renderRealtimeTimelinePreview } from "./previewStage.js";
import {
  selectClipState,
  selectionUnitClipIds,
  syncTimelineSelectionClasses
} from "./selection.js";
import { state } from "./state.js";
import { textStyleUi } from "./text.js";
import { renderTimeline } from "./timeline.js";
import { canvasPx, clamp, roundUi } from "./util.js";

const PREVIEW_ALIGNMENT_SNAP_PX = 11;

function previewPositionAxisSnap(center, size, pixels, axis) {
  const candidates = axis === "x"
    ? [
        { delta: 0.5 - center, position: 0.5, label: "Vertical center" },
        { delta: size / 2 - center, position: 0, label: "Left edge" },
        { delta: 1 - size / 2 - center, position: 1, label: "Right edge" }
      ]
    : [
        { delta: 0.5 - center, position: 0.5, label: "Horizontal center" },
        { delta: size / 2 - center, position: 0, label: "Top edge" },
        { delta: 1 - size / 2 - center, position: 1, label: "Bottom edge" }
      ];
  const best = candidates.sort((a, b) => Math.abs(a.delta) - Math.abs(b.delta))[0];
  return Math.abs(best.delta * pixels) <= PREVIEW_ALIGNMENT_SNAP_PX ? best : null;
}

function snapPreviewMoveTransform(transform, stageRect, disabled = false) {
  if (disabled) return { transform, guides: {} };
  const x = previewPositionAxisSnap(transform.centerX, transform.width, stageRect.width, "x");
  const y = previewPositionAxisSnap(transform.centerY, transform.height, stageRect.height, "y");
  return {
    transform: {
      ...transform,
      centerX: clamp(transform.centerX + (x?.delta ?? 0), 0, 1),
      centerY: clamp(transform.centerY + (y?.delta ?? 0), 0, 1)
    },
    guides: { ...(x ? { x } : {}), ...(y ? { y } : {}) }
  };
}

function previewSizeAxisSnap(center, size, pixels, axis) {
  const candidates = axis === "x"
    ? [
        { size: center * 2, position: 0, label: "Left edge" },
        { size: (1 - center) * 2, position: 1, label: "Right edge" }
      ]
    : [
        { size: center * 2, position: 0, label: "Top edge" },
        { size: (1 - center) * 2, position: 1, label: "Bottom edge" }
      ];
  const valid = candidates
    .filter((candidate) => candidate.size >= 0.02 && candidate.size <= 4)
    .map((candidate) => ({ ...candidate, distance: Math.abs(candidate.size - size) * pixels / 2 }))
    .sort((a, b) => a.distance - b.distance);
  return valid[0]?.distance <= PREVIEW_ALIGNMENT_SNAP_PX ? valid[0] : null;
}

function passivePreviewCenterGuide(center, pixels, axis) {
  if (Math.abs(center - 0.5) * pixels > PREVIEW_ALIGNMENT_SNAP_PX) return null;
  return {
    position: 0.5,
    label: axis === "x" ? "Vertical center" : "Horizontal center"
  };
}

function snapPreviewResizeTransform(transform, startTransform, mode, stageRect, disabled = false) {
  if (disabled) return { transform, guides: {} };
  const xSnap = mode !== "height"
    ? previewSizeAxisSnap(transform.centerX, transform.width, stageRect.width, "x")
    : null;
  const ySnap = mode !== "width"
    ? previewSizeAxisSnap(transform.centerY, transform.height, stageRect.height, "y")
    : null;
  const guides = {};
  let snapped = { ...transform };
  if (mode === "proportional") {
    const choices = [
      ...(xSnap ? [{ axis: "x", snap: xSnap }] : []),
      ...(ySnap ? [{ axis: "y", snap: ySnap }] : [])
    ].sort((a, b) => a.snap.distance - b.snap.distance);
    const best = choices[0];
    if (best) {
      const factor = best.axis === "x"
        ? best.snap.size / Math.max(0.02, startTransform.width)
        : best.snap.size / Math.max(0.02, startTransform.height);
      snapped.width = clamp(startTransform.width * factor, 0.02, 4);
      snapped.height = clamp(startTransform.height * factor, 0.02, 4);
      guides[best.axis] = best.snap;
    }
  } else {
    if (xSnap) {
      snapped.width = xSnap.size;
      guides.x = xSnap;
    }
    if (ySnap) {
      snapped.height = ySnap.size;
      guides.y = ySnap;
    }
  }
  guides.x ??= passivePreviewCenterGuide(snapped.centerX, stageRect.width, "x");
  guides.y ??= passivePreviewCenterGuide(snapped.centerY, stageRect.height, "y");
  return { transform: snapped, guides };
}

function renderPreviewAlignmentGuides(stage, guides = {}) {
  clearPreviewAlignmentGuides(stage);
  for (const [axis, guide] of Object.entries(guides)) {
    if (!guide) continue;
    const node = document.createElement("div");
    node.className = `preview-alignment-guide ${axis === "x" ? "vertical" : "horizontal"}`;
    node.classList.toggle("far-edge", guide.position >= 0.999);
    if (axis === "x") node.style.left = `${guide.position * 100}%`;
    else node.style.top = `${guide.position * 100}%`;
    node.innerHTML = `<span>${escapeHtml(guide.label)}</span>`;
    stage.appendChild(node);
  }
}

function clearPreviewAlignmentGuides(stage = $("preview")) {
  stage?.querySelectorAll?.(".preview-alignment-guide").forEach((guide) => guide.remove());
}

export function startPreviewLayerDrag(event, clip, layer) {
  if (event.button !== 0 || !["video", "text", "lottie", "image"].includes(clipMediaType(clip))) return;
  const stage = layer.closest(".preview-stage");
  if (!stage) return;
  event.preventDefault();
  event.stopPropagation();
  const toggleOffOnClick = !event.shiftKey && !event.ctrlKey && !event.metaKey
    && [...selectionUnitClipIds(clip.id)].every((id) => state.selectedClips.has(id));
  if (event.shiftKey || event.ctrlKey || event.metaKey || !state.selectedClips.has(clip.id)) {
    selectClipState(clip.id, event.ctrlKey || event.metaKey, event.shiftKey);
  }
  syncTimelineSelectionClasses();
  renderSelection();
  // A click in the monitor selects the visual immediately. Keep the resize
  // affordance available even while the preview itself is not re-rendering.
  const selected = state.selectedClips.has(clip.id);
  layer.classList.toggle("selected", selected);
  syncPreviewTransformHandles(layer, clip, selected);

  const stageRect = stage.getBoundingClientRect();
  const startTransform = transformUi(clip);
  state.previewTextDrag = {
    clipId: clip.id,
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    stageWidth: Math.max(1, stageRect.width),
    stageHeight: Math.max(1, stageRect.height),
    startTransform,
    transform: startTransform,
    moved: false,
    toggleOffOnClick
  };
  layer.classList.add("dragging");
  try { layer.setPointerCapture(event.pointerId); } catch { /* Ignore unavailable pointer capture. */ }

  const onMove = (moveEvent) => updatePreviewTextDrag(moveEvent, layer);
  const onUp = (upEvent) => finishPreviewTextDrag(upEvent, layer, onMove, onUp).catch((error) => log(error.message));
  document.addEventListener("pointermove", onMove);
  document.addEventListener("pointerup", onUp, { once: true });
}

function updatePreviewTextDrag(event, layer) {
  const drag = state.previewTextDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  event.preventDefault();
  const dx = (event.clientX - drag.startX) / drag.stageWidth;
  const dy = (event.clientY - drag.startY) / drag.stageHeight;
  const rawTransform = {
    ...drag.startTransform,
    centerX: clamp(drag.startTransform.centerX + dx, 0, 1),
    centerY: clamp(drag.startTransform.centerY + dy, 0, 1)
  };
  const stage = layer.closest(".preview-stage");
  const snapped = snapPreviewMoveTransform(rawTransform, {
    width: drag.stageWidth,
    height: drag.stageHeight
  }, event.altKey);
  const transform = snapped.transform;
  if (stage) renderPreviewAlignmentGuides(stage, snapped.guides);
  drag.transform = transform;
  state.previewTransformDrafts.set(drag.clipId, transform);
  drag.moved = drag.moved || Math.abs(event.clientX - drag.startX) > 2 || Math.abs(event.clientY - drag.startY) > 2;
  applyPreviewLayerTransform(layer, transform);
  $("clip-x").value = Math.round(transform.centerX * 100);
  $("clip-y").value = Math.round(transform.centerY * 100);
}

async function finishPreviewTextDrag(event, layer, onMove, onUp) {
  document.removeEventListener("pointermove", onMove);
  document.removeEventListener("pointerup", onUp);
  const drag = state.previewTextDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  event.preventDefault();
  try { layer.releasePointerCapture(event.pointerId); } catch { /* Ignore stale pointer capture. */ }
  layer.classList.remove("dragging");
  clearPreviewAlignmentGuides(layer.closest(".preview-stage"));
  state.previewTextDrag = null;
  if (!drag.moved) {
    state.previewTransformDrafts.delete(drag.clipId);
    if (drag.toggleOffOnClick) {
      for (const id of selectionUnitClipIds(drag.clipId)) state.selectedClips.delete(id);
      state.selectedClip = [...state.selectedClips][0] ?? null;
      if (!state.selectedClip) state.selectionAnchorClip = null;
      renderTimeline();
      renderSelection();
      renderMedia();
      renderRealtimeTimelinePreview(state.currentFrame);
    }
    return;
  }
  try {
    await tool("set_clip_properties", { clipIds: [drag.clipId], transform: drag.transform });
  } finally {
    state.previewTransformDrafts.delete(drag.clipId);
  }
  state.selectedClip = drag.clipId;
  state.selectedClips = selectionUnitClipIds(drag.clipId);
}

export function syncPreviewTransformHandles(layer, clip, selected) {
  layer.classList.toggle("selected", selected);
  if (!selected) {
    layer.classList.remove("crop-editing");
    layer.classList.remove("cropped-selection");
    layer.querySelectorAll(".preview-transform-handle").forEach((handle) => handle.remove());
    layer.querySelector(".preview-crop-frame")?.remove();
    layer.querySelector(".preview-selection-frame")?.remove();
    return;
  }
  const cropping = state.cropEditing?.clipId === clip.id;
  layer.classList.toggle("crop-editing", cropping);
  const handles = cropping
    ? [
        { mode: "crop-left", className: "crop crop-left", title: "Crop left edge" },
        { mode: "crop-right", className: "crop crop-right", title: "Crop right edge" },
        { mode: "crop-top", className: "crop crop-top", title: "Crop top edge" },
        { mode: "crop-bottom", className: "crop crop-bottom", title: "Crop bottom edge" }
      ]
    : [
        { mode: "proportional", className: "preview-resize-handle proportional", title: "Resize proportionally" },
        { mode: "resize-left", className: "axis-resize resize-left", title: "Resize width from left" },
        { mode: "resize-right", className: "axis-resize resize-right", title: "Resize width from right" },
        { mode: "resize-top", className: "axis-resize resize-top", title: "Resize height from top" },
        { mode: "resize-bottom", className: "axis-resize resize-bottom", title: "Resize height from bottom" },
        { mode: "rotate", className: "rotate", title: "Rotate · drag around the element" }
      ];
  const wantedModes = new Set(handles.map(({ mode }) => mode));
  layer.querySelectorAll(".preview-transform-handle").forEach((handle) => {
    if (!wantedModes.has(handle.dataset.transformHandle)) handle.remove();
  });
  for (const config of handles) {
    let handle = layer.querySelector(`[data-transform-handle="${config.mode}"]`);
    if (!handle) {
      handle = document.createElement("span");
      handle.className = `preview-transform-handle ${config.className}`;
      handle.dataset.transformHandle = config.mode;
      layer.appendChild(handle);
    }
    handle.title = config.title;
    handle.setAttribute("aria-label", config.title);
    handle.onpointerdown = (event) => config.mode.startsWith("crop-")
      ? startPreviewLayerCrop(event, clip, layer, config.mode.slice(5))
      : startPreviewLayerResize(event, clip, layer, config.mode);
  }
  const crop = cropAtUi(clip, state.currentFrame);
  syncPreviewCropFrame(layer, crop);
  syncPreviewSelectionFrame(layer, crop);
}

function previewTransformAxes(transform) {
  const rotation = (transform.rotation || 0) * Math.PI / 180;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const flipX = transform.flipHorizontal ? -1 : 1;
  const flipY = transform.flipVertical ? -1 : 1;
  return {
    x: { x: cos * flipX, y: sin * flipX },
    y: { x: -sin * flipY, y: cos * flipY }
  };
}

function previewVisibleTransformFrame(transform, crop, stageRect) {
  const value = normalizedPreviewCrop(crop);
  const remainingX = Math.max(0.02, 1 - value.left - value.right);
  const remainingY = Math.max(0.02, 1 - value.top - value.bottom);
  const axes = previewTransformAxes(transform);
  const offsetX = transform.width * stageRect.width * (value.left - value.right) / 2;
  const offsetY = transform.height * stageRect.height * (value.top - value.bottom) / 2;
  return {
    centerX: transform.centerX + (axes.x.x * offsetX + axes.y.x * offsetY) / stageRect.width,
    centerY: transform.centerY + (axes.x.y * offsetX + axes.y.y * offsetY) / stageRect.height,
    width: transform.width * remainingX,
    height: transform.height * remainingY,
    remainingX,
    remainingY
  };
}

function previewTransformFromVisibleFrame(transform, crop, visibleFrame, stageRect) {
  const value = normalizedPreviewCrop(crop);
  const remainingX = Math.max(0.02, 1 - value.left - value.right);
  const remainingY = Math.max(0.02, 1 - value.top - value.bottom);
  const next = {
    ...transform,
    width: clamp(visibleFrame.width / remainingX, 0.02, 4),
    height: clamp(visibleFrame.height / remainingY, 0.02, 4)
  };
  const axes = previewTransformAxes(next);
  const offsetX = next.width * stageRect.width * (value.left - value.right) / 2;
  const offsetY = next.height * stageRect.height * (value.top - value.bottom) / 2;
  next.centerX = visibleFrame.centerX - (axes.x.x * offsetX + axes.y.x * offsetY) / stageRect.width;
  next.centerY = visibleFrame.centerY - (axes.x.y * offsetX + axes.y.y * offsetY) / stageRect.height;
  return next;
}

function startPreviewLayerResize(event, clip, layer, mode = "proportional") {
  if (event.button !== 0) return;
  event.stopPropagation();
  event.preventDefault();
  const stage = layer.closest(".preview-stage");
  if (!stage) return;
  const stageRect = stage.getBoundingClientRect();
  const startTransform = transformUi(clip);
  const startCrop = normalizedPreviewCrop(cropAtUi(clip, state.currentFrame));
  const startVisibleFrame = previewVisibleTransformFrame(startTransform, startCrop, stageRect);
  const hasCrop = startCrop.left > 0 || startCrop.right > 0 || startCrop.top > 0 || startCrop.bottom > 0;
  const style = textStyleUi(clip);
  const startX = event.clientX;
  const startY = event.clientY;
  const centerX = stageRect.left + startVisibleFrame.centerX * stageRect.width;
  const centerY = stageRect.top + startVisibleFrame.centerY * stageRect.height;
  const startDistance = Math.max(1, Math.hypot(startX - centerX, startY - centerY));
  const startAngle = Math.atan2(startY - centerY, startX - centerX);
  const text = layer.querySelector(".preview-text-layer");
  let factor = 1;
  let latestTransform = { ...startTransform };
  let moved = false;
  layer.classList.add("dragging");
  layer.dataset.transformMode = mode;

  const onMove = (moveEvent) => {
    const dx = moveEvent.clientX - startX;
    const dy = moveEvent.clientY - startY;
    let transform = { ...startTransform };
    const axes = previewTransformAxes(startTransform);
    const localX = dx * axes.x.x + dy * axes.x.y;
    const localY = dx * axes.y.x + dy * axes.y.y;
    const visibleFrame = { ...startVisibleFrame };
    if (mode === "resize-right" || mode === "resize-left") {
      visibleFrame.width = mode === "resize-right"
        ? clamp(startVisibleFrame.width + localX / Math.max(1, stageRect.width), 0.02 * startVisibleFrame.remainingX, 4 * startVisibleFrame.remainingX)
        : clamp(startVisibleFrame.width - localX / Math.max(1, stageRect.width), 0.02 * startVisibleFrame.remainingX, 4 * startVisibleFrame.remainingX);
      const edgeTravel = (mode === "resize-right"
        ? visibleFrame.width - startVisibleFrame.width
        : startVisibleFrame.width - visibleFrame.width) * stageRect.width;
      visibleFrame.centerX = startVisibleFrame.centerX + axes.x.x * edgeTravel / (2 * stageRect.width);
      visibleFrame.centerY = startVisibleFrame.centerY + axes.x.y * edgeTravel / (2 * stageRect.height);
      transform = previewTransformFromVisibleFrame(startTransform, startCrop, visibleFrame, stageRect);
    } else if (mode === "resize-bottom" || mode === "resize-top") {
      visibleFrame.height = mode === "resize-bottom"
        ? clamp(startVisibleFrame.height + localY / Math.max(1, stageRect.height), 0.02 * startVisibleFrame.remainingY, 4 * startVisibleFrame.remainingY)
        : clamp(startVisibleFrame.height - localY / Math.max(1, stageRect.height), 0.02 * startVisibleFrame.remainingY, 4 * startVisibleFrame.remainingY);
      const edgeTravel = (mode === "resize-bottom"
        ? visibleFrame.height - startVisibleFrame.height
        : startVisibleFrame.height - visibleFrame.height) * stageRect.height;
      visibleFrame.centerX = startVisibleFrame.centerX + axes.y.x * edgeTravel / (2 * stageRect.width);
      visibleFrame.centerY = startVisibleFrame.centerY + axes.y.y * edgeTravel / (2 * stageRect.height);
      transform = previewTransformFromVisibleFrame(startTransform, startCrop, visibleFrame, stageRect);
    } else if (mode === "rotate") {
      const angle = Math.atan2(moveEvent.clientY - centerY, moveEvent.clientX - centerX);
      let angleDelta = angle - startAngle;
      if (angleDelta > Math.PI) angleDelta -= Math.PI * 2;
      if (angleDelta < -Math.PI) angleDelta += Math.PI * 2;
      transform.rotation = Math.round((startTransform.rotation + angleDelta * 180 / Math.PI) * 10) / 10;
      transform = previewTransformFromVisibleFrame(transform, startCrop, startVisibleFrame, stageRect);
    } else {
      factor = clamp(Math.hypot(moveEvent.clientX - centerX, moveEvent.clientY - centerY) / startDistance, 0.05, 8);
      visibleFrame.width = clamp(startTransform.width * factor, 0.02, 4) * startVisibleFrame.remainingX;
      visibleFrame.height = clamp(startTransform.height * factor, 0.02, 4) * startVisibleFrame.remainingY;
      transform = previewTransformFromVisibleFrame(startTransform, startCrop, visibleFrame, stageRect);
    }
    const snapped = mode === "proportional" && !hasCrop
      ? snapPreviewResizeTransform(transform, startTransform, mode, stageRect, moveEvent.altKey)
      : { transform, guides: {} };
    transform = snapped.transform;
    renderPreviewAlignmentGuides(stage, snapped.guides);
    latestTransform = transform;
    state.previewTransformDrafts.set(clip.id, latestTransform);
    moved = moved || Math.hypot(dx, dy) > 2;
    applyPreviewLayerTransform(layer, latestTransform);
    if (mode === "proportional") {
      factor = latestTransform.width / Math.max(0.02, startTransform.width);
    }
    if (text && mode === "proportional") {
      text.style.fontSize = canvasPx(Math.max(6, style.fontSize * style.fontScale * factor));
      $("text-size").value = Math.max(6, Math.round(style.fontSize * factor));
    }
    $("clip-w").value = Math.round(latestTransform.width * 100);
    $("clip-h").value = Math.round(latestTransform.height * 100);
    $("clip-rotation").value = roundUi(latestTransform.rotation);
    moveEvent.preventDefault();
  };

  const onUp = async () => {
    document.removeEventListener("pointermove", onMove);
    layer.classList.remove("dragging");
    clearPreviewAlignmentGuides(stage);
    delete layer.dataset.transformMode;
    if (!moved) {
      state.previewTransformDrafts.delete(clip.id);
      return;
    }
    try {
      await tool("set_clip_properties", {
        clipIds: [clip.id],
        transform: latestTransform,
        ...(text && mode === "proportional" ? { fontSize: Math.max(6, Math.round(style.fontSize * factor)) } : {})
      });
      state.selectedClip = clip.id;
      state.selectedClips = selectionUnitClipIds(clip.id);
    } catch (error) {
      log(error.message);
    } finally {
      state.previewTransformDrafts.delete(clip.id);
    }
  };

  document.addEventListener("pointermove", onMove);
  document.addEventListener("pointerup", onUp, { once: true });
}

export function previewTransformCss(transform) {
  return [
    `rotate(${transform.rotation}deg)`,
    `scaleX(${transform.flipHorizontal ? -1 : 1})`,
    `scaleY(${transform.flipVertical ? -1 : 1})`
  ].join(" ");
}

function applyPreviewLayerTransform(layer, transform) {
  layer.style.left = `${(transform.centerX - transform.width / 2) * 100}%`;
  layer.style.top = `${(transform.centerY - transform.height / 2) * 100}%`;
  layer.style.width = `${transform.width * 100}%`;
  layer.style.height = `${transform.height * 100}%`;
  layer.style.transform = previewTransformCss(transform);
}
