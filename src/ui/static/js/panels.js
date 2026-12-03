import { $ } from "./dom.js";
import { renderSoundPanel } from "./sounds.js";
import { state } from "./state.js";
import {
  destroyPanelLottiePreviews,
  initStickerPreviews,
  loadPopularLottieAnimations,
  renderStickerPanel,
  setStickerPreviewsPlaying,
  stickerPanelSignature
} from "./stickers.js";
import { renderTextPanel } from "./text.js";
import { renderTransitionPanel } from "./transitionPanel.js";
import { clamp } from "./util.js";

export function initPanelResize() {
  const workspace = $("workspace");
  if (!workspace) return;

  const panelLimits = {
    left: { min: 280, preferredMax: 420 },
    right: { min: 280, preferredMax: 380 }
  };
  const centerMinimum = 780;
  const resizeHandlesWidth = 6;

  function currentPanelWidths() {
    const cols = getComputedStyle(workspace).gridTemplateColumns.split(" ");
    return { left: parseFloat(cols[0]) || 304, right: parseFloat(cols[4]) || 304 };
  }

  function clampPanelWidth(side, requested, otherWidth) {
    const limits = panelLimits[side];
    const availableMax = workspace.clientWidth - otherWidth - centerMinimum - resizeHandlesWidth;
    const max = Math.max(limits.min, Math.min(limits.preferredMax, availableMax));
    return clamp(requested, limits.min, max);
  }

  function normalizePanelWidths() {
    const widths = currentPanelWidths();
    const left = clampPanelWidth("left", widths.left, widths.right);
    const right = clampPanelWidth("right", widths.right, left);
    workspace.style.setProperty("--left-w", `${left}px`);
    workspace.style.setProperty("--right-w", `${right}px`);
  }

  function startResize(event, side) {
    event.preventDefault();
    const handle = event.currentTarget;
    handle.classList.add("dragging");
    const startX = event.clientX;
    const startWidths = currentPanelWidths();
    const startW = startWidths[side];
    const otherW = startWidths[side === "left" ? "right" : "left"];

    const onMove = (e) => {
      const dx = e.clientX - startX;
      const requested = startW + (side === "left" ? dx : -dx);
      const newW = clampPanelWidth(side, requested, otherW);
      workspace.style.setProperty(side === "left" ? "--left-w" : "--right-w", `${newW}px`);
    };
    const onUp = () => {
      handle.classList.remove("dragging");
      document.removeEventListener("pointermove", onMove);
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp, { once: true });
  }

  const resizeLeft = $("resize-left");
  const resizeRight = $("resize-right");
  if (resizeLeft) resizeLeft.addEventListener("pointerdown", (e) => startResize(e, "left"));
  if (resizeRight) resizeRight.addEventListener("pointerdown", (e) => startResize(e, "right"));
  normalizePanelWidths();
  window.addEventListener("resize", normalizePanelWidths);
}

export function initLibraryTabs() {
  const tabs = [...document.querySelectorAll("[data-library-tab]")];
  const panes = [...document.querySelectorAll("[data-library-pane]")];
  for (const tab of tabs) {
    tab.addEventListener("click", () => {
      for (const other of tabs) other.classList.toggle("active", other === tab);
      for (const pane of panes) pane.hidden = pane.dataset.libraryPane !== tab.dataset.libraryTab;
      const stickersActive = tab.dataset.libraryTab === "stickers";
      if (stickersActive) initStickerPreviews();
      // Pause the animated thumbnails when their pane is hidden: seven
      // looping canvases would otherwise burn CPU while editing.
      setStickerPreviewsPlaying(stickersActive);
    });
  }
}

export function initPanelTabs() {
  const tabs = [...document.querySelectorAll("[data-panel-tab]")];
  for (const tab of tabs) {
    tab.addEventListener("click", () => activatePanelTab(tab.dataset.panelTab));
  }
  for (const button of document.querySelectorAll("[data-open-panel]")) {
    button.addEventListener("click", () => activatePanelTab(button.dataset.openPanel));
  }
}

function activatePanelTab(panelName) {
  const tabs = [...document.querySelectorAll("[data-panel-tab]")];
  const tab = tabs.find((candidate) => candidate.dataset.panelTab === panelName);
  if (!tab) return;
  for (const other of tabs) other.classList.toggle("active", other === tab);
  for (const pane of document.querySelectorAll("[data-panel-pane]")) {
    pane.hidden = pane.dataset.panelPane !== panelName;
  }
  destroyPanelLottiePreviews();
  if (panelName === "text") renderTextPanel();
  if (panelName === "stickers") {
    renderStickerPanel();
    loadPopularLottieAnimations();
  }
  if (panelName === "sounds") renderSoundPanel();
  if (panelName === "transitions") renderTransitionPanel();
}

function activePanelTab() {
  return document.querySelector("[data-panel-tab].active")?.dataset.panelTab ?? "media";
}

export function refreshPanels() {
  const tab = activePanelTab();
  if (tab === "text") {
    renderTextPanel();
  } else if (tab === "stickers") {
    const signature = (state.media?.entries ?? []).filter((item) => item.type === "lottie").map((item) => item.id).join("|");
    if (signature !== stickerPanelSignature) renderStickerPanel();
  } else if (tab === "sounds") {
    renderSoundPanel();
  } else if (tab === "transitions") {
    renderTransitionPanel();
  }
}
