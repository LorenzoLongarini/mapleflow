import { checkAudioCleanupFromUi } from "./audioCleanup.js";
import { $ } from "./dom.js";
import { activeGenerationProvider, activeGenerationSecrets } from "./generation.js";
import { log } from "./log.js";
import { state } from "./state.js";
import { clamp } from "./util.js";

export function renderAiWorkspaceStatus(target = document.querySelector("[data-ai-workspace-tab].active")?.dataset.aiWorkspaceTab ?? "captions") {
  const status = $("ai-status");
  const providerState = activeGenerationSecrets();
  const configured = Boolean(providerState.configured || providerState.envConfigured);
  const verification = state.generationKeyVerification?.[activeGenerationProvider()] ?? providerState.verification;
  status.className = "ai-status";
  if (target === "captions") {
    status.textContent = "Local";
    status.classList.add("ok");
  } else if (target === "cleanup") {
    status.textContent = state.audioCleanupStatus?.ready ? "Local ready" : state.audioCleanupStatus ? "Engine issue" : "Included";
    status.classList.toggle("ok", Boolean(state.audioCleanupStatus?.ready));
  } else {
    status.textContent = verification === "invalid" ? "Key error" : verification === "valid" ? "Key verified" : configured ? "Key saved" : "No API key";
    status.classList.toggle("ok", verification === "valid");
  }
}

export function setAiProgress(message, kind = "", percent = undefined) {
  const node = $("ai-progress");
  const messageNode = $("ai-progress-message");
  const hasMessage = Boolean(message);
  node.hidden = !hasMessage && percent === undefined;
  messageNode.textContent = message ?? "";
  messageNode.hidden = !hasMessage;
  node.className = `hint ai-progress ${kind}`;
  node.classList.toggle("percentage-only", !hasMessage);
  const track = $("caption-progress-track");
  const fill = $("caption-progress-fill");
  const percentage = $("ai-progress-percent");
  track.hidden = percent === undefined;
  track.classList.toggle("indeterminate", percent === null);
  if (typeof percent === "number") {
    state.transcriptionPercent = clamp(percent, 0, 100);
    fill.style.width = `${state.transcriptionPercent}%`;
    fill.style.transform = "none";
    percentage.textContent = `${Math.round(state.transcriptionPercent)}%`;
    percentage.hidden = false;
  } else {
    fill.style.width = "";
    fill.style.transform = "";
    percentage.hidden = true;
  }
}

export function initAiWorkspaceTabs() {
  const tabs = [...document.querySelectorAll("[data-ai-workspace-tab]")];
  const panes = [...document.querySelectorAll("[data-ai-workspace-pane]")];
  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      const target = tab.dataset.aiWorkspaceTab;
      for (const other of tabs) {
        const active = other === tab;
        other.classList.toggle("active", active);
        other.setAttribute("aria-selected", String(active));
      }
      for (const pane of panes) pane.hidden = pane.dataset.aiWorkspacePane !== target;
      renderAiWorkspaceStatus(target);
      if (target === "cleanup") checkAudioCleanupFromUi().catch((error) => log(`Audio cleanup check: ${error.message}`));
    });
  }
  tabs.forEach((tab) => tab.setAttribute("aria-selected", String(tab.classList.contains("active"))));
}
