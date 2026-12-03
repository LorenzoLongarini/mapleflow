import { $ } from "./dom.js";
import { clamp } from "./util.js";

let globalLoaderDepth = 0;

export function showGlobalLoader(message = "Loading MapleFlow…") {
  globalLoaderDepth += 1;
  const loader = $("global-loader");
  if (!loader) return;
  $("global-loader-message").textContent = message;
  loader.hidden = false;
}

export function setGlobalLoaderProgress(percent, stage = undefined) {
  const progress = $("global-loader-progress");
  const fill = $("global-loader-progress-fill");
  const label = $("global-loader-percent");
  if (!progress || !fill || !label) return;
  const safePercent = clamp(Number(percent) || 0, 0, 100);
  progress.hidden = false;
  fill.style.width = `${safePercent}%`;
  label.textContent = `${Math.round(safePercent)}%`;
  if (stage) $("global-loader-message").textContent = stage;
}

function clearGlobalLoaderProgress() {
  const progress = $("global-loader-progress");
  const fill = $("global-loader-progress-fill");
  if (progress) progress.hidden = true;
  if (fill) fill.style.width = "0%";
}

export function hideGlobalLoader() {
  globalLoaderDepth = Math.max(0, globalLoaderDepth - 1);
  if (globalLoaderDepth === 0 && $("global-loader")) {
    $("global-loader").hidden = true;
    clearGlobalLoaderProgress();
  }
}

export async function withGlobalLoader(message, task) {
  showGlobalLoader(message);
  try {
    return await task();
  } finally {
    hideGlobalLoader();
  }
}
