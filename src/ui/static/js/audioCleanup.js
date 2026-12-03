import { api, tool } from "./api.js";
import { $ } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { hideGlobalLoader, setGlobalLoaderProgress, showGlobalLoader } from "./loader.js";
import { log } from "./log.js";
import { actionTargetClipIds } from "./selection.js";
import { renderSettings } from "./settings.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { clamp } from "./util.js";

let audioCleanupProgressTimer = null;
let audioCleanupProgressRequestInFlight = false;

function setAudioCleanupProgress(percent, stage, kind = "running") {
  const progress = $("audio-cleanup-progress");
  const track = $("audio-cleanup-progress-track");
  const fill = $("audio-cleanup-progress-fill");
  const label = $("audio-cleanup-progress-percent");
  const message = $("audio-cleanup-progress-message");
  if (!progress || !track || !fill || !label || !message) return;
  const safePercent = clamp(Number(percent) || 0, 0, 100);
  progress.hidden = false;
  progress.className = `audio-cleanup-progress ${kind}`;
  fill.style.width = `${safePercent}%`;
  label.textContent = `${Math.round(safePercent)}%`;
  message.textContent = stage || "Denoise in progress…";
  track.setAttribute("aria-valuenow", String(Math.round(safePercent)));
  if (kind === "running") {
    const button = $("clean-selected-audio");
    if (button) button.textContent = `Denoising… ${Math.round(safePercent)}%`;
  }
}

async function refreshAudioCleanupLoaderProgress() {
  if (audioCleanupProgressRequestInFlight) return;
  audioCleanupProgressRequestInFlight = true;
  try {
    const progress = await api("/api/audio-cleanup/progress");
    if (progress?.active) {
      setGlobalLoaderProgress(progress.percent, progress.stage);
      setAudioCleanupProgress(progress.percent, progress.stage);
    }
  } catch {
    // Cleanup itself reports the actionable error; a transient progress poll
    // must never interrupt the running render.
  } finally {
    audioCleanupProgressRequestInFlight = false;
  }
}

async function withAudioCleanupProgress(task) {
  const startingStage = "Denoise started · Preparing selected audio…";
  showGlobalLoader(startingStage);
  setGlobalLoaderProgress(2, startingStage);
  setAudioCleanupProgress(2, startingStage);
  const pendingTask = Promise.resolve().then(task);
  refreshAudioCleanupLoaderProgress().catch(() => {});
  audioCleanupProgressTimer = window.setInterval(() => {
    refreshAudioCleanupLoaderProgress().catch(() => {});
  }, 220);
  try {
    const result = await pendingTask;
    setGlobalLoaderProgress(100, "Audio cleanup complete");
    setAudioCleanupProgress(100, "Denoise complete · Cleaned audio added to the timeline", "complete");
    return result;
  } catch (error) {
    setAudioCleanupProgress(0, `Denoise failed · ${error instanceof Error ? error.message : "Unknown error"}`, "error");
    throw error;
  } finally {
    if (audioCleanupProgressTimer) window.clearInterval(audioCleanupProgressTimer);
    audioCleanupProgressTimer = null;
    audioCleanupProgressRequestInFlight = false;
    hideGlobalLoader();
  }
}

export function renderAudioCleanupSettings() {
  const status = state.audioCleanupStatus;
  const node = $("audio-cleanup-status");
  if (!node) return;
  node.className = "ai-key-state";
  if (!status) {
    node.textContent = "DeepFilterNet3 is included with MapleFlow. Open this workspace to verify the local engine.";
  } else if (status.ready) {
    node.textContent = status.verified
      ? "DeepFilterNet3 engine verified and ready. Select one or more timeline clips, then clean their audible group."
      : "DeepFilterNet3 is included and ready. Select one or more timeline clips, then clean their audible group.";
    node.classList.add("ok");
  } else {
    node.textContent = status.diagnostics?.[0] ?? "The bundled DeepFilterNet3 engine needs repair.";
    node.classList.add("warn");
  }
  const hasSelection = actionTargetClipIds().length > 0;
  $("clean-selected-audio").disabled = Boolean(state.audioCleanupBusy) || !status?.ready || !hasSelection;
  $("clean-selected-audio").title = !hasSelection
    ? "Select a timeline clip or group first"
    : status?.ready
      ? "Create a cleaned DeepFilterNet3 mix on a new audio lane"
      : "Verify or repair the bundled DeepFilterNet3 engine first";
}

function audioCleanupRequestOptions(options = {}) {
  return {
    runtimePath: $("deepfilter-runtime-path").value.trim() || undefined,
    modelPath: $("deepfilter-model-path").value.trim() || undefined,
    postFilter: $("deepfilter-post-filter").checked,
    replaceOriginal: $("deepfilter-replace-original").checked,
    ...(options.verifyRuntime ? { verifyRuntime: true } : {})
  };
}

export async function checkAudioCleanupFromUi() {
  const button = $("check-audio-cleanup");
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    state.audioCleanupStatus = await api("/api/tools/get_audio_cleanup_status", {
      method: "POST",
      body: JSON.stringify(audioCleanupRequestOptions({ verifyRuntime: true }))
    });
    renderSettings();
    log(state.audioCleanupStatus.ready ? "DeepFilterNet3 is ready." : state.audioCleanupStatus.diagnostics?.[0] ?? "DeepFilterNet3 needs setup.");
  } finally {
    button.disabled = false;
    button.textContent = original;
    renderSettings();
  }
}

async function cleanSelectedAudioFromUi() {
  const clipIds = actionTargetClipIds();
  if (!clipIds.length) return log("Select a timeline clip or grouped clips first.");
  state.audioCleanupBusy = true;
  renderSettings();
  const button = $("clean-selected-audio");
  const original = button.textContent;
  button.textContent = "Cleaning…";
  try {
    const result = await withAudioCleanupProgress(() => tool("clean_audio", {
      clipIds,
      ...audioCleanupRequestOptions()
    }));
    state.selectedClip = result.clipId ?? null;
    state.selectedClips = new Set(result.clipId ? [result.clipId] : []);
    state.activeTrackId = state.timeline?.tracks?.[result.trackIndex]?.id ?? state.activeTrackId;
    renderTimeline();
    renderSelection();
    log("DeepFilterNet3 cleaned mix added on a new audio lane.");
  } finally {
    state.audioCleanupBusy = false;
    button.textContent = original;
    checkAudioCleanupFromUi().catch((error) => log(`Audio cleanup check: ${error.message}`));
  }
}

export function initAudioCleanup() {
  $("check-audio-cleanup").onclick = () => checkAudioCleanupFromUi().catch((error) => log(error.message));
  $("clean-selected-audio").onclick = () => cleanSelectedAudioFromUi().catch((error) => log(error.message));
}
