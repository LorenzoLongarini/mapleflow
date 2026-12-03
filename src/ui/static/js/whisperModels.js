import { setAiProgress } from "./aiWorkspace.js";
import { api } from "./api.js";
import { $, escapeHtml } from "./dom.js";
import { log } from "./log.js";
import { refresh } from "./refresh.js";
import { saveAppSettingsFromUi } from "./settings.js";
import { state } from "./state.js";
import { clamp, formatFileSize } from "./util.js";

export function renderWhisperModels() {
  const models = Array.isArray(state.whisperModels) ? state.whisperModels : [];
  const select = $("whisper-model");
  const activeId = state.settings?.whisperModel ?? "large-v3-turbo-q5_0";
  select.innerHTML = models
    .filter((model) => model.installed)
    .map((model) => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.name)} · ${formatFileSize(model.sizeBytes)}</option>`)
    .join("");
  if ([...select.options].some((option) => option.value === activeId)) select.value = activeId;
  const active = models.find((model) => model.id === activeId);
  $("whisper-active-name").textContent = active?.name ?? activeId;
  $("whisper-active-size").textContent = active
    ? `${active.installed ? "Installed" : "Not installed"} · ${formatFileSize(active.sizeBytes)}`
    : "Model status unavailable";
  const list = $("whisper-model-list");
  list.innerHTML = "";
  const orderedModels = [...models].sort((left, right) =>
    Number(right.id === activeId) - Number(left.id === activeId)
    || Number(right.installed) - Number(left.installed));
  for (const model of orderedModels) {
    const row = document.createElement("div");
    row.className = `whisper-model-row ${model.active || model.id === activeId ? "active" : ""} ${model.installed ? "installed" : "available"}`;
    const stateLabel = model.id === activeId ? "In use" : model.installed ? "Installed" : "Not installed";
    row.innerHTML = `<div class="whisper-model-copy"><strong>${escapeHtml(model.name)}</strong><small>${formatFileSize(model.sizeBytes)}</small></div><span class="whisper-model-state">${stateLabel}</span>`;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = model.id === activeId ? "Active" : model.installed ? "Use" : "Download";
    button.disabled = model.id === activeId;
    button.onclick = () => (model.installed ? activateWhisperModel(model.id) : downloadWhisperModel(model.id))
      .catch((error) => log(error.message));
    row.appendChild(button);
    list.appendChild(row);
  }
  if (models.length === 0) list.innerHTML = `<span class="hint">The model catalog is currently unavailable.</span>`;
}

async function downloadWhisperModel(modelId) {
  const status = $("whisper-download-status");
  status.hidden = false;
  status.classList.remove("error");
  $("whisper-download-message").textContent = "Preparing download…";
  $("whisper-download-percent").textContent = "0%";
  $("whisper-download-fill").style.width = "0%";
  await api("/api/whisper/models/download", { method: "POST", body: JSON.stringify({ modelId }) });
  while (true) {
    const progress = await api("/api/whisper/models/download/progress");
    const percent = clamp(Number(progress.percent ?? 0), 0, 100);
    $("whisper-download-message").textContent = progress.message ?? "Downloading model…";
    $("whisper-download-percent").textContent = `${percent.toFixed(1)}%`;
    $("whisper-download-fill").style.width = `${percent}%`;
    if (progress.state === "complete") {
      await refresh();
      return;
    }
    if (progress.state === "error") {
      status.classList.add("error");
      throw new Error(progress.message ?? "Model download failed.");
    }
    await new Promise((resolve) => window.setTimeout(resolve, 500));
  }
}

async function activateWhisperModel(modelId) {
  await saveAppSettingsFromUi({ whisperModel: modelId, whisperEndpoint: "local" });
  renderWhisperModels();
}

export function setWhisperModelModal(open) {
  const modal = $("whisper-model-modal");
  modal.hidden = !open;
  if (open) {
    renderWhisperModels();
    $("close-whisper-models").focus();
  }
}

async function testWhisperEndpointFromUi() {
  const button = $("test-whisper-endpoint");
  button.disabled = true;
  const original = button.textContent;
  button.textContent = "Checking…";
  setAiProgress("Starting the local transcription engine…");
  try {
    const result = await api("/api/whisper/status", { method: "POST", body: "{}" });
    setAiProgress(`Local transcription engine is ready (${result.mode === "whisperCpp" ? "native" : "compatible"} runtime).`, "ok");
  } catch (error) {
    setAiProgress(`Local transcription engine is unavailable: ${error.message}`, "error");
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

export function initWhisperModels() {
  $("whisper-model").onchange = () => activateWhisperModel($("whisper-model").value).catch((error) => log(error.message));
  $("manage-whisper-models").onclick = () => setWhisperModelModal(true);
  $("close-whisper-models").onclick = () => setWhisperModelModal(false);
  $("whisper-model-modal").addEventListener("pointerdown", (event) => {
    if (event.target === $("whisper-model-modal")) setWhisperModelModal(false);
  });
  $("test-whisper-endpoint").onclick = () => testWhisperEndpointFromUi().catch((error) => setAiProgress(error.message, "error"));
}
