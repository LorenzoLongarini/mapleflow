import { tool } from "./api.js";
import { findClip, findClipLocation, touchingClip } from "./clips.js";
import { $ } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { scheduleInspectorSave } from "./inspectorControls.js";
import { log } from "./log.js";
import { previewTransitionAtCut } from "./playback.js";
import { selectedClipIds } from "./selection.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { makeTemplateDraggable } from "./timelineInsert.js";
import {
  applyCrossfade,
  applyTransitionPreset,
  clearTransitionAtCut,
  cutKey,
  findTargetCut,
  resizeMotionTransitionAtCut,
  timelineCuts,
  transitionDetailsAtCut,
  transitionPreset,
  transitionPresets
} from "./transitions.js";
import { clamp, formatTimecode } from "./util.js";

export function renderTransitionInspector(clip) {
  const status = $("transition-status");
  if (!status) return;
  const cuts = timelineCuts().filter((cut) => cut.trackType !== "audio");
  const selectedCut = cuts.find((cut) => cutKey(cut) === state.selectedTransitionCut)
    ?? (clip ? cuts.find((cut) => cut.incoming.id === clip.id || cut.outgoing.id === clip.id) : null);
  const details = selectedCut ? transitionDetailsAtCut(selectedCut) : null;
  const previewButton = $("transition-preview-selected");
  const removeButton = $("remove-transition");
  previewButton.disabled = !selectedCut;
  removeButton.disabled = !selectedCut || !details?.active;
  if (!clip) {
    status.textContent = "Select a clip";
    if (!state.transitionDurationFrames) state.transitionDurationFrames = Math.max(1, Math.round((state.timeline?.fps ?? 30) / 2));
    syncTransitionDurationControls(state.transitionDurationFrames);
    return;
  }
  if (selectedCut) {
    state.selectedTransitionCut = cutKey(selectedCut);
    const maxFrames = Math.max(1, Math.min(
      (state.timeline?.fps ?? 30) * 3,
      selectedCut.outgoing.durationFrames,
      selectedCut.incoming.durationFrames
    ));
    $("transition-duration").max = String(maxFrames);
    const duration = clamp(state.transitionDurationFrames ?? details.durationFrames, 1, maxFrames);
    syncTransitionDurationControls(duration);
    status.textContent = details.active
      ? `${details.name} · ${details.durationFrames} frame${details.durationFrames === 1 ? "" : "s"} · cut ${formatTimecode(selectedCut.frame, state.timeline.fps)}`
      : `Clean cut · ${formatTimecode(selectedCut.frame, state.timeline.fps)} · choose a transition from the left panel`;
    return;
  }
  const fadeIn = Number(clip.fadeInFrames ?? 0);
  const fadeOut = Number(clip.fadeOutFrames ?? 0);
  const loc = findClipLocation(clip.id);
  const next = loc ? touchingClip(loc.trackIndex, clip, "next") : null;
  const previous = loc ? touchingClip(loc.trackIndex, clip, "previous") : null;
  const parts = [
    fadeIn > 0 ? `fade in ${fadeIn}f` : "no fade in",
    fadeOut > 0 ? `fade out ${fadeOut}f` : "no fade out"
  ];
  // A crossfade lives on the incoming side: its fade-in plays over the held
  // outgoing clip (whose fade-out, if any, is suppressed at the butt cut).
  if (next && Number(next.fadeInFrames ?? 0) > 0) parts.push("crossfade next");
  if (previous && fadeIn > 0) parts.push("crossfade previous");
  status.textContent = parts.join(" - ");
  const suggested = Math.max(fadeIn, fadeOut, Math.round((state.timeline?.fps ?? 30) / 2), 1);
  if (!state.transitionDurationFrames) state.transitionDurationFrames = suggested;
  syncTransitionDurationControls(state.transitionDurationFrames);
}

export async function addCrossfadeFromUi(clipId = state.selectedClip, fadeFrames = selectedTransitionDurationFrames()) {
  if (!clipId) return log("Select the outgoing clip first.");
  const loc = findClipLocation(clipId);
  if (!loc) return log("Selected clip was not found.");
  const clip = loc.clip;
  const next = touchingClip(loc.trackIndex, clip, "next");
  if (!next) return log("No touching next clip found for crossfade.");
  await applyCrossfade(clip, next, fadeFrames);
  state.selectedClip = clip.id;
  state.selectedClips = new Set([clip.id, next.id]);
}

export function selectedTransitionDurationFrames() {
  return Math.max(1, Math.round(Number(state.transitionDurationFrames) || Number($("transition-duration").value) || (state.timeline?.fps ?? 30) / 2));
}

async function applySelectedFade(edge) {
  const ids = selectedClipIds();
  if (ids.length === 0) return log("Select a clip first.");
  const fadeFrames = selectedTransitionDurationFrames();
  await tool("set_clip_properties", {
    clipIds: ids,
    ...(edge === "in" ? { fadeInFrames: fadeFrames } : { fadeOutFrames: fadeFrames })
  });
}

async function updateSelectedTransitionDuration(targetCut = null, requestedFrames = null) {
  const cut = targetCut ?? timelineCuts().find((candidate) => cutKey(candidate) === state.selectedTransitionCut);
  if (!cut) return log("Select a transition marker first.");
  const details = transitionDetailsAtCut(cut);
  if (!details.active) return log("This is a clean cut; add a transition first.");
  const frames = Math.max(1, Math.round(requestedFrames ?? selectedTransitionDurationFrames()));
  if (["crossfade", "fade", "flash"].includes(details.type)) {
    await applyTransitionPreset(details.type, cut, frames);
  } else if (details.type === "fade-out") {
    await tool("set_clip_properties", { clipIds: [cut.outgoing.id], fadeOutFrames: frames });
  } else {
    await resizeMotionTransitionAtCut(cut, details.durationFrames, frames);
  }
  state.transitionDurationFrames = frames;
  const refreshed = timelineCuts().find((candidate) => cutKey(candidate) === state.selectedTransitionCut) ?? cut;
  renderTransitionInspector(findClip(refreshed.incoming.id));
  renderTimeline();
  log(`Transition duration updated to ${frames} frames.`);
  previewTransitionAtCut(refreshed, frames);
}

async function removeTransitionFromUi() {
  const selectedCut = timelineCuts().find((candidate) => cutKey(candidate) === state.selectedTransitionCut);
  if (selectedCut) {
    const details = transitionDetailsAtCut(selectedCut);
    if (!details.active) return log("This cut has no transition to remove.");
    await clearTransitionAtCut(selectedCut);
    state.selectedClip = selectedCut.incoming.id;
    state.selectedClips = new Set([selectedCut.outgoing.id, selectedCut.incoming.id]);
    renderTimeline();
    renderSelection();
    renderTransitionInspector(findClip(selectedCut.incoming.id));
    log(`Transition removed from ${formatTimecode(selectedCut.frame, state.timeline.fps)}.`);
    return;
  }
  if (!state.selectedClip) return log("Select a clip first.");
  const ids = new Set(selectedClipIds());
  const loc = findClipLocation(state.selectedClip);
  if (loc) {
    const previous = touchingClip(loc.trackIndex, loc.clip, "previous");
    const next = touchingClip(loc.trackIndex, loc.clip, "next");
    if (previous) ids.add(previous.id);
    if (next) ids.add(next.id);
  }
  await tool("set_clip_properties", {
    clipIds: [...ids],
    fadeInFrames: 0,
    fadeOutFrames: 0
  });
  state.selectedClip = loc?.clip.id ?? state.selectedClip;
  state.selectedClips = new Set([state.selectedClip]);
}

export function renderTransitionPanel() {
  const list = $("transition-panel-list");
  list.innerHTML = "";
  const target = findTargetCut();
  const targetDetails = target ? transitionDetailsAtCut(target) : null;
  const fps = Math.max(1, state.timeline?.fps ?? 30);
  const maxFrames = target
    ? Math.max(1, Math.min(fps * 3, target.outgoing.durationFrames, target.incoming.durationFrames))
    : fps * 3;
  const initialFrames = state.transitionDurationFrames ?? targetDetails?.durationFrames ?? Math.round(fps / 2);
  state.transitionDurationFrames = clamp(Math.round(initialFrames), 1, maxFrames);
  $("transition-panel-duration").max = String(maxFrames);
  syncTransitionDurationControls(state.transitionDurationFrames);

  const previewPreset = transitionPreset(state.transitionPreviewType);
  const demo = $("transition-preview-demo");
  demo.className = `transition-demo demo-${previewPreset.type}`;
  $("transition-preview-name").textContent = previewPreset.name;
  $("transition-preview-play").disabled = !target;

  const info = document.createElement("p");
  info.className = "hint";
  info.textContent = target
    ? `Selected cut · V${target.trackIndex + 1} · ${formatTimecode(target.frame, state.timeline.fps)} · ${targetDetails?.active ? `${targetDetails.name}, ${targetDetails.durationFrames} frames` : "clean cut"}.`
    : "No cut available: place two clips back to back, or split one with C.";
  list.appendChild(info);
  for (const preset of transitionPresets) {
    const card = document.createElement("div");
    card.className = `transition-card ${preset.type === state.transitionPreviewType ? "selected" : ""}`;
    card.title = `Drag ${preset.name} onto a cut`;
    card.innerHTML = [
      `<div class="transition-demo demo-${preset.type}"><span class="demo-a"></span><span class="demo-b"></span></div>`,
      `<div class="transition-card-info"><strong>${preset.name}</strong></div>`,
      `<div class="transition-card-actions"><button class="transition-preview" title="Show this transition preview">&#9654;</button><button class="transition-apply" title="Apply at the selected cut">+</button></div>`
    ].join("");
    const choosePreset = () => {
      state.transitionPreviewType = preset.type;
      renderTransitionPanel();
    };
    card.onclick = (event) => {
      if (event.target.closest("button")) return;
      choosePreset();
    };
    card.querySelector(".transition-preview").onclick = choosePreset;
    card.querySelector(".transition-apply").onclick = async () => {
      const cut = findTargetCut();
      if (!cut) return log("No cut available for a transition: place two clips back to back first.");
      try {
        const duration = selectedTransitionDurationFrames();
        await applyTransitionPreset(preset.type, cut, duration);
        log(`${preset.name} applied at ${formatTimecode(cut.frame, state.timeline.fps)}.`);
        renderTransitionPanel();
        const refreshedCut = timelineCuts().find((candidate) => cutKey(candidate) === state.selectedTransitionCut) ?? cut;
        previewTransitionAtCut(refreshedCut, duration);
      } catch (error) {
        log(error.message);
      }
    };
    makeTemplateDraggable(card, { kind: "transition", type: preset.type, name: preset.name });
    list.appendChild(card);
  }
  if (targetDetails?.active) {
    const remove = document.createElement("button");
    remove.className = "transition-clear";
    remove.textContent = `Remove ${targetDetails.name}`;
    remove.onclick = async () => {
      try {
        await clearTransitionAtCut(target);
        log(`Transition removed at ${formatTimecode(target.frame, state.timeline.fps)}.`);
        renderTransitionPanel();
      } catch (error) {
        log(error.message);
      }
    };
    list.appendChild(remove);
  }
}

function syncTransitionDurationControls(frames) {
  const value = Math.max(1, Math.round(frames));
  state.transitionDurationFrames = value;
  $("transition-panel-duration").value = String(value);
  $("transition-duration").value = String(value);
  const label = `${value} frame${value === 1 ? "" : "s"} · ${(value / Math.max(1, state.timeline?.fps ?? 30)).toFixed(2)} s`;
  $("transition-panel-duration-value").textContent = label;
  $("transition-duration-value").textContent = label;
}

function scheduleTransitionDurationSave() {
  const cut = timelineCuts().find((candidate) => cutKey(candidate) === state.selectedTransitionCut);
  if (!cut || !transitionDetailsAtCut(cut).active) return;
  const frames = selectedTransitionDurationFrames();
  scheduleInspectorSave("transition-duration", () => updateSelectedTransitionDuration(cut, frames), 260);
}

export function initTransitionControls() {
  $("transition-panel-duration").oninput = () => {
    syncTransitionDurationControls(Number($("transition-panel-duration").value) || 1);
    scheduleTransitionDurationSave();
  };

  $("transition-duration").oninput = () => {
    syncTransitionDurationControls(Number($("transition-duration").value) || 1);
    scheduleTransitionDurationSave();
  };

  $("transition-preview-play").onclick = () => {
    const cut = findTargetCut();
    if (cut) previewTransitionAtCut(cut, selectedTransitionDurationFrames());
  };

  $("transition-preview-selected").onclick = () => {
    const cut = findTargetCut();
    if (cut) previewTransitionAtCut(cut, selectedTransitionDurationFrames());
  };

  $("transition-fade-in").onclick = () => applySelectedFade("in").catch((error) => log(error.message));
  $("transition-fade-out").onclick = () => applySelectedFade("out").catch((error) => log(error.message));
  $("crossfade-next").onclick = () => addCrossfadeFromUi().catch((error) => log(error.message));
  $("remove-transition").onclick = () => removeTransitionFromUi().catch((error) => log(error.message));
}
