import { renderAudioCleanupSettings } from "./audioCleanup.js";
import { transformUi } from "./clipGeometry.js";
import {
  allTimelineClipLocations,
  clipDisplayName,
  clipMediaType,
  findClip,
  linkedAudioClipForVisualClip
} from "./clips.js";
import { $ } from "./dom.js";
import { effectByType, effectParamNumber, renderEffectToggles } from "./effects.js";
import {
  manualMaskInverted,
  maskPointsForClip,
  renderMaskEditorOverlay,
  syncMaskInverseControl,
  updateMaskBlurStrengthLabel
} from "./mask.js";
import { syncPreviewCropControl } from "./previewCrop.js";
import { selectionUnitClipIds, syncGroupControls } from "./selection.js";
import { state } from "./state.js";
import { renderTextStyleControls } from "./text.js";
import { renderTransitionInspector } from "./transitionPanel.js";
import { clamp, formatDuration } from "./util.js";

export function renderSelection() {
  renderAudioCleanupSettings();
  const clip = findClip(state.selectedClip);
  if (clip) {
    const count = state.selectedClips.size;
    const linkedUnitCount = selectionUnitClipIds(clip.id).size;
    const groupCount = clip.editGroupId
      ? allTimelineClipLocations().filter(({ clip: candidate }) => candidate.editGroupId === clip.editGroupId).length
      : 0;
    const countLabel = groupCount > 1
      ? ` [Group · ${groupCount} clips]`
      : count > linkedUnitCount ? ` [+${count - linkedUnitCount} more]` : "";
    const type = clipMediaType(clip);
    $("fit-image-frame").hidden = type !== "image";
    syncPreviewCropControl(clip, type);
    const linkedAudio = type === "video" ? linkedAudioClipForVisualClip(clip) : null;
    const transform = transformUi(clip);
    setInspectorMode(type);
    $("selection").textContent = `${clipDisplayName(clip, type)}${countLabel}\n${linkedAudio ? "video + audio" : type} - start ${clip.startFrame}, ${clip.durationFrames} frames`;
    $("clip-start").value = clip.startFrame;
    $("clip-duration").value = clip.durationFrames;
    syncOpacityControls(clip.opacity ?? 1, type !== "audio");
    if (document.activeElement !== $("clip-text")) {
      $("clip-text").value = type === "text" ? (clip.textContent ?? "") : "";
    }
    $("clip-text").disabled = type !== "text";
    if (type === "text") renderTextStyleControls(clip);
    $("clip-x").value = Math.round(transform.centerX * 100);
    $("clip-y").value = Math.round(transform.centerY * 100);
    $("clip-w").value = Math.round(transform.width * 100);
    $("clip-h").value = Math.round(transform.height * 100);
    $("clip-rotation").value = transform.rotation;
    $("clip-speed").value = clip.speed ?? 1;
    $("clip-volume").value = Math.round((linkedAudio?.volume ?? clip.volume ?? 1) * 100);
    $("clip-trim-start").value = clip.trimStartFrame ?? 0;
    $("clip-trim-end").value = clip.trimEndFrame ?? 0;
    renderTransitionInspector(clip);
    renderEffectToggles(clip, type);
    const background = effectByType(clip, "background");
    const points = maskPointsForClip(clip);
    $("mask-point-count").value = points.length;
    syncMaskInverseControl(manualMaskInverted(background));
    const maskStrength = effectParamNumber(background, "blur", Number($("mask-blur-strength").value) || 14);
    $("mask-blur-strength").value = maskStrength;
    updateMaskBlurStrengthLabel(maskStrength);
    $("mask-expand").value = effectParamNumber(background, "manualExpand", Number($("mask-expand").value) || 0);
    $("mask-feather").value = effectParamNumber(background, "manualFeather", Number($("mask-feather").value) || 20);
    renderMaskEditorOverlay();
    syncGroupControls();
    return;
  }
  const media = state.media?.entries.find((item) => item.id === state.selectedMedia);
  $("fit-image-frame").hidden = true;
  syncPreviewCropControl(null, null);
  setInspectorMode(null);
  $("selection").textContent = media ? `${media.name}\n${media.type} - ${formatDuration(media.duration)}` : "Nothing selected";
  for (const id of [
    "clip-start", "clip-duration", "clip-opacity", "clip-text", "clip-x", "clip-y", "clip-w", "clip-h",
    "clip-rotation", "clip-speed", "clip-volume", "clip-trim-start", "clip-trim-end"
  ]) {
    $(id).value = "";
  }
  $("clip-opacity-slider").value = "100";
  $("clip-opacity-slider").disabled = true;
  $("clip-opacity-value").textContent = "—";
  $("clip-text").disabled = true;
  $("mask-point-count").value = 0;
  $("mask-blur-strength").value = 14;
  updateMaskBlurStrengthLabel(14);
  syncMaskInverseControl(false);
  renderEffectToggles(null, null);
  renderMaskEditorOverlay();
  syncGroupControls();
}

function setInspectorMode(type) {
  const hasClip = Boolean(type);
  const visual = ["video", "image", "text", "lottie"].includes(type);
  const media = ["video", "audio"].includes(type);
  setSectionVisible("inspector-position", hasClip);
  setSectionVisible("inspector-text", type === "text");
  setSectionVisible("inspector-transform", visual);
  setSectionVisible("inspector-playback", media);
  setSectionVisible("inspector-trim", hasClip && type !== "text");
  setSectionVisible("inspector-transition", hasClip && type !== "text");
  setSectionVisible("inspector-blur", ["video", "image"].includes(type));
  setSectionVisible("inspector-color", ["video", "image"].includes(type));
  setSectionVisible("inspector-actions", hasClip);
  if (!hasClip) renderTransitionInspector(null);
  const preferred = !state.inspectorHasClip && hasClip
    ? (type === "text" ? "inspector-text" : ["image", "lottie"].includes(type) ? "inspector-transform" : "inspector-position")
    : !hasClip
      ? "inspector-log"
      : null;
  state.inspectorHasClip = hasClip;
  syncInspectorTabs(preferred);
}

function setSectionVisible(id, visible) {
  const node = $(id);
  if (node) node.hidden = !visible;
}

export function activateInspectorSection(sectionId, options = {}) {
  const tabs = [...document.querySelectorAll("[data-inspector-target]")];
  const activeTab = tabs.find((tab) => inspectorTabSectionIds(tab).includes(sectionId))
    ?? tabs.find((tab) => tab.dataset.inspectorTarget === sectionId);
  const activeSectionIds = activeTab ? inspectorTabSectionIds(activeTab) : [sectionId];
  if (!activeSectionIds.some((id) => {
    const section = $(id);
    return Boolean(section && !section.hidden);
  })) return;
  const previous = state.inspectorSection;
  state.inspectorSection = activeTab?.dataset.inspectorTarget ?? sectionId;
  for (const panel of document.querySelectorAll("#inspector-content > .inspector-section")) {
    const active = activeSectionIds.includes(panel.id) && !panel.hidden;
    panel.classList.toggle("inspector-section-active", active);
    panel.setAttribute("aria-hidden", String(!active));
    if (active && panel instanceof HTMLDetailsElement) panel.open = true;
  }
  for (const tab of tabs) {
    const active = tab === activeTab;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    if (active && options.focus) tab.focus();
  }
  if (previous !== state.inspectorSection) $("inspector-content").scrollTop = 0;
}

function inspectorTabSectionIds(tab) {
  return String(tab?.dataset?.inspectorSections ?? tab?.dataset?.inspectorTarget ?? "")
    .split(/\s+/)
    .filter(Boolean);
}

function syncInspectorTabs(preferred = null) {
  const tabs = [...document.querySelectorAll("[data-inspector-target]")];
  const visibleTabs = tabs.filter((tab) => {
    const visible = inspectorTabSectionIds(tab).some((id) => {
      const section = $(id);
      return Boolean(section && !section.hidden);
    });
    tab.hidden = !visible;
    return visible;
  });
  const preferredTab = preferred
    ? visibleTabs.find((tab) => inspectorTabSectionIds(tab).includes(preferred))
    : null;
  const currentTab = visibleTabs.find((tab) => tab.dataset.inspectorTarget === state.inspectorSection);
  const next = preferredTab?.dataset.inspectorTarget
    ?? currentTab?.dataset.inspectorTarget
    ?? visibleTabs[0]?.dataset.inspectorTarget;
  if (next) activateInspectorSection(next);
}

export function initInspectorTabs() {
  const tabs = [...document.querySelectorAll("[data-inspector-target]")];
  for (const [index, tab] of tabs.entries()) {
    const sectionId = tab.dataset.inspectorTarget;
    tab.id = `inspector-tab-${sectionId.replace(/^inspector-/, "")}`;
    const sectionIds = inspectorTabSectionIds(tab);
    tab.setAttribute("aria-controls", sectionIds.join(" "));
    for (const id of sectionIds) {
      const section = $(id);
      section?.setAttribute("role", "tabpanel");
      section?.setAttribute("aria-labelledby", tab.id);
    }
    tab.addEventListener("click", () => activateInspectorSection(sectionId));
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      const visible = tabs.filter((candidate) => !candidate.hidden);
      const current = visible.indexOf(tab);
      const direction = ["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1;
      const next = visible[(current + direction + visible.length) % visible.length];
      if (!next) return;
      event.preventDefault();
      activateInspectorSection(next.dataset.inspectorTarget, { focus: true });
    });
    if (index > 0) tab.tabIndex = -1;
  }
  for (const summary of document.querySelectorAll("#inspector-content > details > summary")) {
    summary.addEventListener("click", (event) => {
      if (!event.target.closest(".info-button")) event.preventDefault();
    });
  }
}

export function syncOpacityControls(value, enable = true) {
  const opacity = clamp(Number(value) || 0, 0, 1);
  const percent = Math.round(opacity * 100);
  $("clip-opacity").value = percent;
  $("clip-opacity-slider").value = percent;
  $("clip-opacity-slider").disabled = !enable;
  $("clip-opacity-value").textContent = `${percent}%`;
}

export function initInfoButtons() {
  for (const button of document.querySelectorAll(".info-button")) {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
  }
}
