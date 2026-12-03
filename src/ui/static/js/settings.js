import { renderAiWorkspaceStatus } from "./aiWorkspace.js";
import { api, tool } from "./api.js";
import { renderAudioCleanupSettings } from "./audioCleanup.js";
import { $ } from "./dom.js";
import { renderGenerationProviderSettings } from "./generation.js";
import { log } from "./log.js";
import { renderPreviewGrid } from "./preview.js";
import { state } from "./state.js";
import { roundUi } from "./util.js";
import { renderWhisperModels } from "./whisperModels.js";

export function renderSettings() {
  $("fps").value = state.timeline.fps;
  $("width").value = state.timeline.width;
  $("height").value = state.timeline.height;
  $("background-color").value = validBackgroundColor(state.timeline.backgroundColor);
  renderFormatPreview();
  renderPreviewGrid();
  renderGenerationProviderSettings();
  renderAudioCleanupSettings();
  renderAiWorkspaceStatus();
  $("auto-captions").disabled = Boolean(state.aiBusy);
  renderWhisperModels();
}

export function validBackgroundColor(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : "#000000";
}

function renderFormatPreview() {
  const width = Math.max(1, Math.round(Number($("width").value) || Number(state.timeline?.width) || 1920));
  const height = Math.max(1, Math.round(Number($("height").value) || Number(state.timeline?.height) || 1080));
  const fps = Math.max(1, Number($("fps").value) || Number(state.timeline?.fps) || 30);
  const ratio = width / height;
  const standards = [
    [16 / 9, "16:9"],
    [9 / 16, "9:16"],
    [4 / 3, "4:3"],
    [3 / 4, "3:4"],
    [1, "1:1"],
    [21 / 9, "21:9"]
  ];
  const standard = standards.find(([candidate]) => Math.abs(ratio - candidate) < 0.015);
  const aspect = standard?.[1] ?? `${roundUi(ratio)}:1`;
  const frame = $("format-preview-frame");
  const maxPreviewWidth = 230;
  const maxPreviewHeight = 108;
  const previewWidth = ratio >= maxPreviewWidth / maxPreviewHeight ? maxPreviewWidth : maxPreviewHeight * ratio;
  const previewHeight = ratio >= maxPreviewWidth / maxPreviewHeight ? maxPreviewWidth / ratio : maxPreviewHeight;
  frame.style.width = `${previewWidth}px`;
  frame.style.height = `${previewHeight}px`;
  frame.style.aspectRatio = `${width} / ${height}`;
  frame.style.background = validBackgroundColor($("background-color")?.value ?? state.timeline?.backgroundColor);
  frame.setAttribute("aria-label", `${width} by ${height}, ${aspect}, ${fps} frames per second`);
  $("format-preview-resolution").textContent = `${width} × ${height}`;
  $("format-preview-aspect").textContent = aspect;
  $("format-preview-fps").textContent = String(fps);
  const preset = `${width}x${height}`;
  $("format-preset").value = [...$("format-preset").options].some((option) => option.value === preset)
    ? preset
    : "custom";
}

export async function saveAppSettingsFromUi(patch) {
  state.settings = await api("/api/settings", {
    method: "POST",
    body: JSON.stringify(patch)
  });
  renderSettings();
  log("Settings saved.");
}

export function initProjectFormat() {
  $("save-settings").onclick = async () => {
    await tool("set_project_settings", {
      fps: Number($("fps").value),
      width: Number($("width").value),
      height: Number($("height").value),
      backgroundColor: $("background-color").value
    });
    document.querySelector(".project-format").open = false;
  };
  $("format-preset").onchange = () => {
    const match = /^(\d+)x(\d+)$/.exec($("format-preset").value);
    if (!match) return;
    $("width").value = match[1];
    $("height").value = match[2];
    renderFormatPreview();
    renderPreviewGrid();
  };
  for (const id of ["width", "height", "fps"]) {
    $(id).addEventListener("input", () => {
      renderFormatPreview();
      renderPreviewGrid();
    });
  }
  $("background-color").addEventListener("input", renderFormatPreview);
  document.addEventListener("pointerdown", (event) => {
    const details = document.querySelector(".project-format[open]");
    if (details && !details.contains(event.target)) details.open = false;
  });
}
