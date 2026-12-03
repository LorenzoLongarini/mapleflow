import { api, tool } from "./api.js";
import { clipMediaType, findClip } from "./clips.js";
import { $, cssEscape } from "./dom.js";
import {
  effectByType,
  effectParamNumber,
  effectParamString,
  selectedVideoLocationForEffect,
  selectedVisualClipIds,
  upsertLocalEffect
} from "./effects.js";
import { log } from "./log.js";
import { schedulePreviewFrame } from "./preview.js";
import { ensurePreviewLayerMedia } from "./previewLayers.js";
import { renderRealtimeTimelinePreview } from "./previewStage.js";
import { state } from "./state.js";
import { clamp, roundUi } from "./util.js";

export function renderModeState() {
  const maskClip = state.maskEditing ? findClip(state.selectedClip) : null;
  const activeMask = Boolean(maskClip && clipMediaType(maskClip) === "video");
  if (state.maskEditing && !activeMask) state.maskEditing = false;
  const maskButton = $("manual-mask-blur");
  maskButton.classList.toggle("active", activeMask);
  maskButton.setAttribute("aria-pressed", activeMask ? "true" : "false");
  maskButton.textContent = activeMask ? "Done Editing Area" : "Blur Around an Area…";
  $("mask-tools").hidden = !activeMask;
  $("preview").classList.toggle("mask-mode-active", activeMask);
}

export function isRealtimeBackgroundMaskEffect(effect) {
  return effectParamString(effect, "maskSource", "") === "manual" &&
    effectParamString(effect, "mode", "blur") === "blur";
}

export function manualBackgroundMaskEffect(clip) {
  const effect = effectByType(clip, "background");
  return effect && isRealtimeBackgroundMaskEffect(effect) ? effect : null;
}

export function renderMaskEditorOverlay() {
  const preview = $("preview");
  preview.querySelector(".mask-editor-overlay")?.remove();
  preview.querySelector(".mask-editor-status")?.remove();
  renderModeState();
  if (!state.maskEditing || !state.selectedClip) return;
  const clip = findClip(state.selectedClip);
  if (!clip || clipMediaType(clip) !== "video") return;
  const points = editableMaskPointsForClip(clip);
  $("mask-point-count").value = points.length;

  const status = document.createElement("div");
  applyMaskStatus(status, points);
  preview.appendChild(status);

  const target = preview.querySelector(".preview-stage") ?? preview.querySelector(".preview-image");
  if (!target) return;
  const previewRect = preview.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const overlay = document.createElement("div");
  overlay.className = "mask-editor-overlay";
  overlay.style.left = `${rect.left - previewRect.left}px`;
  overlay.style.top = `${rect.top - previewRect.top}px`;
  overlay.style.width = `${rect.width}px`;
  overlay.style.height = `${rect.height}px`;
  overlay.innerHTML = maskOverlaySvg(points);
  overlay.onpointerdown = (event) => handleMaskPointerDown(event, overlay, clip);
  overlay.onpointermove = (event) => handleMaskPointerMove(event, overlay);
  overlay.onpointerup = (event) => finishMaskPointDrag(event, overlay).catch((error) => log(error.message));
  overlay.onpointercancel = (event) => cancelMaskPointDrag(event, overlay);
  preview.appendChild(overlay);
}

export function editableMaskPointsForClip(clip) {
  return state.maskDraft?.clipId === clip?.id
    ? state.maskDraft.points
    : maskPointsForClip(clip);
}

function handleMaskPointerDown(event, overlay, clip) {
  if (event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  const pointNode = event.target instanceof Element
    ? event.target.closest("[data-mask-point-index]")
    : null;
  const points = editableMaskPointsForClip(clip).map((point) => ({ ...point }));
  if (pointNode) {
    const index = Number(pointNode.getAttribute("data-mask-point-index"));
    if (!Number.isInteger(index) || index < 0 || index >= points.length) return;
    state.maskDrag = { clipId: clip.id, index, points, pointerId: event.pointerId, moved: false };
    try { overlay.setPointerCapture(event.pointerId); } catch { /* Pointer may already be released. */ }
    overlay.classList.add("dragging");
    return;
  }
  const next = [...points, pointFromOverlayEvent(event, overlay)];
  state.maskDraft = { clipId: clip.id, points: next };
  updateMaskOverlayDisplay(overlay, clip, next);
  setManualMaskPoints(next).catch((error) => log(error.message));
}

function handleMaskPointerMove(event, overlay) {
  const drag = state.maskDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  event.preventDefault();
  const clip = findClip(drag.clipId);
  if (!clip) return;
  const points = drag.points.map((point) => ({ ...point }));
  points[drag.index] = pointFromOverlayEvent(event, overlay);
  drag.points = points;
  drag.moved = true;
  state.maskDraft = { clipId: drag.clipId, points };
  updateMaskOverlayDisplay(overlay, clip, points);
}

async function finishMaskPointDrag(event, overlay) {
  const drag = state.maskDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  event.preventDefault();
  try { overlay.releasePointerCapture(event.pointerId); } catch { /* Ignore stale capture. */ }
  overlay.classList.remove("dragging");
  state.maskDrag = null;
  if (!drag.moved) {
    state.maskDraft = null;
    renderMaskEditorOverlay();
    return;
  }
  const points = state.maskDraft?.clipId === drag.clipId ? state.maskDraft.points : drag.points;
  await setManualMaskPoints(points, { immediate: true });
}

function cancelMaskPointDrag(event, overlay) {
  const drag = state.maskDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  try { overlay.releasePointerCapture(event.pointerId); } catch { /* Ignore stale capture. */ }
  overlay.classList.remove("dragging");
  state.maskDrag = null;
  state.maskDraft = null;
  renderMaskEditorOverlay();
}

function pointFromOverlayEvent(event, overlay) {
  const bounds = overlay.getBoundingClientRect();
  return {
    x: clamp((event.clientX - bounds.left) / Math.max(1, bounds.width), 0, 1),
    y: clamp((event.clientY - bounds.top) / Math.max(1, bounds.height), 0, 1)
  };
}

function applyMaskStatus(node, points) {
  const ready = points.length >= 3;
  node.className = `mask-editor-status ${ready ? "ready" : "pending"}`;
  node.textContent = ready ? `MASK EDIT - ${points.length} POINTS` : `MASK EDIT - ${points.length}/3 POINTS`;
}

function updateMaskOverlayDisplay(overlay, clip, points) {
  $("mask-point-count").value = points.length;
  const status = $("preview").querySelector(".mask-editor-status");
  if (status) applyMaskStatus(status, points);
  overlay.innerHTML = maskOverlaySvg(points);
  const layer = $("preview").querySelector(`.preview-layer[data-clip-id="${cssEscape(clip?.id ?? "")}"]`);
  if (layer) ensurePreviewLayerMedia(layer, clip);
  updateRealtimeMaskClipPath(clip, points);
}

function maskOverlaySvg(points) {
  const coords = points.map((point) => `${point.x * 100},${point.y * 100}`).join(" ");
  const fill = points.length >= 3 ? `<polygon class="mask-polygon" points="${coords}" vector-effect="non-scaling-stroke"></polygon>` : "";
  const line = points.length >= 2 ? `<polyline class="mask-line" points="${coords}" vector-effect="non-scaling-stroke"></polyline>` : "";
  const circles = points.map((point, index) => {
    const cx = point.x * 100;
    const cy = point.y * 100;
    const latest = index === points.length - 1 ? " latest" : "";
    return [
      `<g class="mask-point${latest}" data-mask-point-index="${index}">`,
      `<circle class="mask-point-hit" cx="${cx}" cy="${cy}" r="3.2" vector-effect="non-scaling-stroke"></circle>`,
      `<circle class="mask-point-dot" cx="${cx}" cy="${cy}" r="1.15" vector-effect="non-scaling-stroke"><title>${index + 1}</title></circle>`,
      "</g>"
    ].join("");
  }).join("");
  return `<svg viewBox="0 0 100 100" preserveAspectRatio="none">${fill}${line}${circles}</svg>`;
}

export function updateRealtimeMaskClipPath(clip, points = editableMaskPointsForClip(clip)) {
  const layer = $("preview").querySelector(`.preview-layer[data-clip-id="${cssEscape(clip?.id ?? "")}"]`);
  if (!layer) return;
  const effect = manualBackgroundMaskEffect(clip);
  const fg = layer.querySelector(".preview-mask-fg");
  const bg = layer.querySelector(".preview-mask-bg");
  if (!effect || !fg || !bg || points.length < 3) return;
  // Re-assigning the same data-URL mask forces Chrome to re-decode and
  // re-rasterize it on every preview tick; only touch it when it changes.
  const maskSig = [
    JSON.stringify(points),
    effectParamNumber(effect, "manualExpand", 0),
    effectParamNumber(effect, "manualFeather", 20),
    effectParamNumber(effect, "blur", 14),
    manualMaskInverted(effect)
  ].join("|");
  if (layer.dataset.maskSig === maskSig) return;
  layer.dataset.maskSig = maskSig;
  const mask = svgMaskUrl(points, effect);
  // The SVG mask alone defines the edge. A polygon clip-path here would cut
  // away the expanded/feathered pixels and turn the transition hard again.
  fg.style.clipPath = "none";
  fg.style.webkitClipPath = "none";
  fg.style.maskImage = mask;
  fg.style.maskSize = "100% 100%";
  fg.style.maskRepeat = "no-repeat";
  fg.style.webkitMaskImage = mask;
  fg.style.webkitMaskSize = "100% 100%";
  fg.style.webkitMaskRepeat = "no-repeat";
  bg.style.filter = `blur(${Math.max(0, effectParamNumber(effect, "blur", 14))}px)`;
}

function svgMaskUrl(points, effect) {
  const coords = points.map((point) => `${roundUi(point.x * 100)},${roundUi(point.y * 100)}`).join(" ");
  const expand = Math.max(0, effectParamNumber(effect, "manualExpand", 0)) * 100;
  const featherPx = Math.max(0, effectParamNumber(effect, "manualFeather", 20));
  const minDim = Math.max(1, Math.min(state.timeline?.width ?? 1920, state.timeline?.height ?? 1080));
  const feather = roundUi((featherPx / minDim) * 100);
  const stroke = expand > 0 ? `<polygon points="${coords}" fill="none" stroke="white" stroke-width="${roundUi(expand * 2)}" stroke-linejoin="round" />` : "";
  const filter = feather > 0
    ? `<filter id="soft" x="-100" y="-100" width="300" height="300" filterUnits="userSpaceOnUse" primitiveUnits="userSpaceOnUse"><feGaussianBlur stdDeviation="${feather}" /></filter>`
    : "";
  const groupOpen = feather > 0 ? `<g filter="url(#soft)">` : "<g>";
  const inverted = manualMaskInverted(effect);
  const svg = inverted
    ? [
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none">`,
        `<defs>${filter}<mask id="cutout" x="0" y="0" width="100" height="100" maskUnits="userSpaceOnUse" maskContentUnits="userSpaceOnUse" style="mask-type:luminance">`,
        `<rect width="100" height="100" fill="white" />`,
        groupOpen,
        `<polygon points="${coords}" fill="black" />`,
        stroke.replaceAll("white", "black"),
        `</g></mask></defs>`,
        `<rect width="100" height="100" fill="white" mask="url(#cutout)" />`,
        `</svg>`
      ].join("")
    : [
        // No opaque background rect: outside the polygon stays transparent so
        // the blurred layer underneath shows through.
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" preserveAspectRatio="none">`,
        `<defs>${filter}</defs>`,
        groupOpen,
        `<polygon points="${coords}" fill="white" />`,
        stroke,
        `</g>`,
        `</svg>`
      ].join("");
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

function parseMaskPoints(value) {
  try {
    const parsed = JSON.parse(String(value || "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((point) => Number.isFinite(Number(point?.x)) && Number.isFinite(Number(point?.y)))
      .map((point) => ({ x: clamp(Number(point.x), 0, 1), y: clamp(Number(point.y), 0, 1) }))
      .slice(0, 100);
  } catch {
    return [];
  }
}

export function maskPointsForClip(clip) {
  const effect = effectByType(clip, "background");
  return parseMaskPoints(effectParamString(effect, "manualPoints", "[]"));
}

export function manualMaskInverted(effect) {
  return ["true", "1", "yes"].includes(effectParamString(effect, "manualInverted", "false").toLowerCase());
}

function backgroundMaskParams(points) {
  const radius = Number($("mask-blur-strength").value);
  return {
    mode: "blur",
    maskSource: "manual",
    blur: Number.isFinite(radius) && radius > 0 ? radius : 14,
    manualInverted: $("inverse-mask-blur").getAttribute("aria-pressed") === "true" ? "true" : "false",
    manualPoints: JSON.stringify(points.map((point) => ({ x: clamp(point.x, 0, 1), y: clamp(point.y, 0, 1) }))),
    manualExpand: clamp(Number($("mask-expand").value) || 0, 0, 0.2),
    manualFeather: clamp(Number($("mask-feather").value) || 0, 0, 120)
  };
}

export function updateMaskBlurStrengthLabel(value) {
  $("mask-blur-strength-value").textContent = `${Math.round(clamp(Number(value) || 0, 0, 80))} px`;
}

export function syncMaskInverseControl(inverted) {
  const active = Boolean(inverted);
  const button = $("inverse-mask-blur");
  button.classList.toggle("active", active);
  button.setAttribute("aria-pressed", active ? "true" : "false");
  button.textContent = active ? "Inverse: On (Blur Inside)" : "Inverse: Off (Blur Outside)";
  $("mask-area-hint").textContent = active
    ? "Click the preview to add points — 3 or more define the blurred area. Everything outside stays sharp."
    : "Click the preview to add points — 3 or more define the sharp area. Everything outside gets blurred.";
  $("mask-expand").title = active
    ? "Expand the blurred area outward from the drawn outline"
    : "Expand the sharp area outward from the drawn outline";
}

async function toggleManualMaskBlurFromUi() {
  if (state.maskEditing) {
    setMaskEditing(false);
    schedulePreviewFrame(state.currentFrame, true);
    return;
  }
  await enableManualMaskBlurFromUi();
}

async function enableManualMaskBlurFromUi() {
  const loc = selectedVideoLocationForEffect();
  if (!loc) return log("Select a video clip first.");
  setMaskEditing(true);
  renderRealtimeTimelinePreview(state.currentFrame);
  renderMaskEditorOverlay();
}

function setMaskEditing(enabled) {
  state.maskEditing = Boolean(enabled);
  if (!state.maskEditing) {
    state.maskDraft = null;
    state.maskDrag = null;
  }
  state.previewToken += 1;
  renderModeState();
  renderMaskEditorOverlay();
}

function cancelPendingMaskSave() {
  state.maskSaveGeneration += 1;
  if (state.maskSaveTimer) window.clearTimeout(state.maskSaveTimer);
  state.maskSaveTimer = null;
}

function saveManualMaskPoints(clipId, params, immediate = false) {
  const generation = state.maskSaveGeneration;
  const persist = async () => {
    if (generation !== state.maskSaveGeneration) return;
    const result = await api("/api/tools/apply_effect", {
      method: "POST",
      body: JSON.stringify({ clipIds: [clipId], type: "background", params })
    });
    if (generation === state.maskSaveGeneration) log(`apply_effect: ${JSON.stringify(result)}`);
  };
  if (state.maskSaveTimer) window.clearTimeout(state.maskSaveTimer);
  state.maskSaveTimer = null;
  if (immediate) return persist();
  state.maskSaveTimer = window.setTimeout(() => {
    state.maskSaveTimer = null;
    persist().catch((error) => log(error.message));
  }, 180);
  return Promise.resolve();
}

function setManualMaskPoints(points, { immediate = false } = {}) {
  if (!state.selectedClip) return;
  const clip = findClip(state.selectedClip);
  if (!clip || clipMediaType(clip) !== "video") return;
  const params = backgroundMaskParams(points);
  upsertLocalEffect(clip, "background", params);
  // Switching from one video element to the sharp/blurred pair only happens
  // once, when the third point completes a polygon. Subsequent points stay
  // fully incremental and keep pointer interaction smooth.
  const layer = $("preview").querySelector(`.preview-layer[data-clip-id="${cssEscape(clip.id)}"]`);
  if (points.length >= 3 && layer?.dataset.previewMode !== "mask") {
    layer.dataset.previewMode = "";
    ensurePreviewLayerMedia(layer, clip);
  }
  $("mask-point-count").value = maskPointsForClip(clip).length;
  updateRealtimeMaskClipPath(clip, points);
  // Persist after the pointer rests. Re-rendering the full inspector here used
  // to interrupt dragging and made every added point feel like a full refresh.
  return saveManualMaskPoints(clip.id, params, immediate);
}

async function undoMaskPointFromUi() {
  const clip = findClip(state.selectedClip);
  if (!clip) return log("Select a video clip first.");
  const points = maskPointsForClip(clip);
  await setManualMaskPoints(points.slice(0, -1), { immediate: true });
}

async function clearMaskPointsFromUi() {
  const clip = findClip(state.selectedClip);
  if (!clip) return log("Select a video clip first.");
  await setManualMaskPoints([], { immediate: true });
}

async function toggleManualMaskInverseFromUi() {
  const clip = findClip(state.selectedClip);
  if (!clip || clipMediaType(clip) !== "video") return log("Select a video clip first.");
  const inverted = $("inverse-mask-blur").getAttribute("aria-pressed") !== "true";
  syncMaskInverseControl(inverted);
  await setManualMaskPoints(maskPointsForClip(clip), { immediate: true });
}

async function removeManualMaskBlurFromUi() {
  const clipIds = selectedVisualClipIds();
  if (clipIds.length === 0) return log("Select a clip first.");
  cancelPendingMaskSave();
  setMaskEditing(false);
  await tool("remove_effect", { clipIds, type: "background" });
  renderMaskEditorOverlay();
}

let maskParamTimer = null;

export function initMaskControls() {
  $("manual-mask-blur").onclick = () => toggleManualMaskBlurFromUi().catch((error) => log(error.message));
  $("inverse-mask-blur").onclick = () => toggleManualMaskInverseFromUi().catch((error) => log(error.message));
  $("undo-mask-point").onclick = () => undoMaskPointFromUi().catch((error) => log(error.message));
  $("clear-mask-points").onclick = () => clearMaskPointsFromUi().catch((error) => log(error.message));
  $("remove-mask-blur").onclick = () => removeManualMaskBlurFromUi().catch((error) => log(error.message));

  for (const id of ["effect-blur-radius", "mask-blur-strength", "mask-expand", "mask-feather"]) {
    $(id).addEventListener("input", () => {
      if (id === "mask-blur-strength") updateMaskBlurStrengthLabel($(id).value);
      const clip = findClip(state.selectedClip);
      if (!clip || (!state.maskEditing && !manualBackgroundMaskEffect(clip))) return;
      if (maskParamTimer) window.clearTimeout(maskParamTimer);
      maskParamTimer = window.setTimeout(() => {
        maskParamTimer = null;
        setManualMaskPoints(maskPointsForClip(clip)).catch((error) => log(error.message));
      }, 150);
    });
  }
}
