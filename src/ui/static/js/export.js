import { api, tool } from "./api.js";
import { $ } from "./dom.js";
import { log } from "./log.js";
import { prepareAnimatedWebpProxies } from "./proxies.js";
import { state } from "./state.js";
import { ensureLottieProxies } from "./stickers.js";
import { clamp, normalizePathInput } from "./util.js";

function suggestedExportPath(format = "mp4") {
  const projectPath = state.project?.projectPath;
  if (!projectPath) return `Untitled-export.${format}`;
  const separator = projectPath.includes("\\") ? "\\" : "/";
  const parts = projectPath.split(/[\\/]/);
  const name = parts.pop() || "Untitled.mapleflow";
  const dir = parts.join(separator);
  const base = name.replace(/\.mapleflow$/i, "") || "Untitled";
  return `${dir ? `${dir}${separator}` : ""}${base}-export.${format}`;
}

function selectedExportFormat() {
  return $("export-format").value === "webm" ? "webm" : "mp4";
}

function exportFileNameForFormat(name, format = selectedExportFormat()) {
  const stem = String(name ?? "").trim().replace(/\.(mp4|webm)$/i, "") || "export";
  return `${stem}.${format}`;
}

function updateExportFormatUi({ updateFileName = false } = {}) {
  const format = selectedExportFormat();
  if (updateFileName && $("export-name").value.trim()) {
    $("export-name").value = exportFileNameForFormat($("export-name").value, format);
  }
  $("export-modal-title").textContent = `Export ${format.toUpperCase()}`;
  $("export-format-hint").textContent = format === "webm"
    ? "WebM uses VP9 + Opus: compact and ideal for modern web publishing. An existing file with the same name is overwritten."
    : "MP4 uses H.264 + AAC: broadly compatible with players and platforms. An existing file with the same name is overwritten.";
}

function openExportModal({ reset = true } = {}) {
  if (reset) {
    const suggested = suggestedExportPath(selectedExportFormat());
    const separator = suggested.includes("\\") ? "\\" : "/";
    const parts = suggested.split(/[\\/]/);
    $("export-name").value = parts.pop() || `export.${selectedExportFormat()}`;
    $("export-folder").value = parts.join(separator);
    $("export-status").hidden = true;
    $("export-progress").hidden = true;
  }
  updateExportFormatUi();
  $("export-browse").hidden = !window.mapleFlowDesktop?.chooseExportSave;
  $("export-modal").hidden = false;
}

function setExportProgressBar(percent, stage) {
  const bar = $("export-progress");
  bar.hidden = false;
  $("export-progress-fill").style.width = `${clamp(percent, 0, 100)}%`;
  $("export-progress-label").textContent = stage ? `${percent}% · ${stage}` : `${percent}%`;
}

function updateExportControls(progress = {}) {
  const active = Boolean(progress.active);
  state.exportActive = active;
  const queue = $("export-queue");
  queue.hidden = !active;
  if (active) {
    const percent = Math.round(Number(progress.percent) || 0);
    $("export-queue-label").textContent = `Export ${percent}%`;
  }
  $("export-abort").hidden = !active;
  $("export-start").disabled = active;
}

let exportPollTimer = null;

function startExportPolling() {
  stopExportPolling();
  exportPollTimer = window.setInterval(async () => {
    try {
      const progress = await api("/api/export/progress");
      if (progress.active || progress.percent > 0) {
        setExportProgressBar(progress.percent ?? 0, progress.stage ?? "");
      }
      updateExportControls(progress);
    } catch { /* Polling is best-effort while the export request is in flight. */ }
  }, 500);
}

function stopExportPolling() {
  if (exportPollTimer) window.clearInterval(exportPollTimer);
  exportPollTimer = null;
}

function setExportStatus(message, kind = "") {
  const node = $("export-status");
  node.hidden = !message;
  node.textContent = message ?? "";
  node.className = `hint ai-progress ${kind}`;
}

async function runExportFromModal() {
  const name = $("export-name").value.trim();
  const folder = normalizePathInput($("export-folder").value);
  if (!name) return setExportStatus("Enter a file name.", "warn");
  if (!folder) return setExportStatus("Enter a destination folder.", "warn");
  const format = selectedExportFormat();
  const separator = folder.includes("\\") ? "\\" : "/";
  const fileName = exportFileNameForFormat(name, format);
  $("export-name").value = fileName;
  const outputPath = `${folder.replace(/[\\/]+$/, "")}${separator}${fileName}`;
  updateExportControls({ active: true, percent: 0 });
  try {
    const pendingStickers = (state.media?.entries ?? []).some((item) => item.type === "lottie" && !item.proxyRelativePath);
    if (pendingStickers) {
      setExportStatus("Preparing stickers for export…");
      await ensureLottieProxies();
    }
    const pendingWebp = (state.media?.entries ?? []).some((item) => item.animated && !item.proxyRelativePath);
    if (pendingWebp) {
      setExportStatus("Preparing animated WebP files for export…");
      await prepareAnimatedWebpProxies();
      const unavailable = (state.media?.entries ?? []).find((item) => item.animated && !item.proxyRelativePath);
      if (unavailable) throw new Error(`Unable to prepare animated WebP "${unavailable.name}" for export.`);
    }
    setExportStatus("Rendering… you can keep editing in another tab, but don't close this one.");
    setExportProgressBar(0, "Starting");
    startExportPolling();
    const result = await tool("export_project", { mode: "video", outputPath, overwrite: true });
    setExportProgressBar(100, "Done");
    setExportStatus(`Done: saved to ${result.outputPath ?? outputPath}`, "ok");
  } catch (error) {
    const cancelled = /cancelled/i.test(String(error?.message ?? error));
    setExportStatus(cancelled ? "Export cancelled." : `Export failed: ${error.message}`, cancelled ? "warn" : "error");
  } finally {
    stopExportPolling();
    updateExportControls({ active: false });
  }
}

export async function cancelActiveExport() {
  const result = await api("/api/export/cancel", { method: "POST", body: JSON.stringify({}) });
  if (result.cancelled) {
    setExportStatus("Cancelling export…");
    updateExportControls({ active: false });
  }
}

export function initExport() {
  $("export-video").onclick = () => openExportModal();
  $("export-queue-open").onclick = () => openExportModal({ reset: false });
  $("export-cancel").onclick = () => { $("export-modal").hidden = true; };
  $("export-abort").onclick = () => cancelActiveExport().catch((error) => setExportStatus(error.message, "error"));
  $("export-queue-cancel").onclick = () => cancelActiveExport().catch((error) => log(error.message));
  $("export-start").onclick = () => runExportFromModal().catch((error) => setExportStatus(error.message, "error"));
  $("export-format").onchange = () => updateExportFormatUi({ updateFileName: true });
  $("export-browse").onclick = async () => {
    const suggested = `${normalizePathInput($("export-folder").value)}${$("export-folder").value.includes("\\") ? "\\" : "/"}${exportFileNameForFormat($("export-name").value || "export", selectedExportFormat())}`;
    const chosen = await window.mapleFlowDesktop?.chooseExportSave?.(suggested);
    if (!chosen) return;
    const parts = chosen.split(/[\\/]/);
    const separator = chosen.includes("\\") ? "\\" : "/";
    $("export-name").value = parts.pop() || `export.${selectedExportFormat()}`;
    $("export-folder").value = parts.join(separator);
    if (/\.webm$/i.test($("export-name").value)) $("export-format").value = "webm";
    if (/\.mp4$/i.test($("export-name").value)) $("export-format").value = "mp4";
    updateExportFormatUi();
  };

  // The desktop host also cancels exports during shutdown. This browser-side
  // signal covers a web tab being closed while a render is active.
  window.addEventListener("pagehide", () => {
    if (!state.exportActive) return;
    try { navigator.sendBeacon("/api/export/cancel", new Blob(["{}"], { type: "application/json" })); } catch { /* Host shutdown still cancels. */ }
  });
}
