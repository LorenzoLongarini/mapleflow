import { tool } from "./api.js";
import { removeClipsFromUi } from "./clipActions.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { renderMedia } from "./mediaLibrary.js";
import { setCurrentFrame } from "./playback.js";
import {
  groupSelectedClipsFromUi,
  selectedClipIds,
  ungroupSelectedClipsFromUi
} from "./selection.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { addCrossfadeFromUi } from "./transitionPanel.js";

const contextMenu = document.createElement("div");

export function showContextMenu(x, y, clip) {
  contextMenu.innerHTML = "";
  const halfSec = Math.max(1, Math.round(state.timeline.fps / 2));
  const items = [
    ["Split Here", () => tool("split_clips", { splits: [{ clipId: clip.id, atFrame: state.currentFrame }] }).catch((e) => log(e.message))],
    ["Add Crossfade (0.5s)", () => addCrossfadeFromUi(clip.id, halfSec).catch((e) => log(e.message))],
    ["Remove Fade", () => tool("set_clip_properties", { clipIds: [clip.id], fadeInFrames: 0, fadeOutFrames: 0 }).catch((e) => log(e.message))],
    ...(selectedClipIds().length > 1
      ? [["Group Selected", () => groupSelectedClipsFromUi().catch((e) => log(e.message))]]
      : []),
    ...(clip.editGroupId
      ? [["Ungroup", () => ungroupSelectedClipsFromUi().catch((e) => log(e.message))]]
      : []),
    ["Delete Clip", () => removeClipsFromUi([clip.id]).catch((e) => log(e.message))],
    ["Select", () => { state.selectedClip = clip.id; setCurrentFrame(clip.startFrame); renderMedia(); renderTimeline(); renderSelection(); }]
  ];
  for (const [label, action] of items) {
    const item = document.createElement("div");
    item.className = "context-menu-item";
    item.textContent = label;
    item.onclick = (e) => { e.stopPropagation(); hideContextMenu(); action(); };
    contextMenu.appendChild(item);
  }
  contextMenu.style.display = "block";
  contextMenu.style.left = `${x}px`;
  contextMenu.style.top = `${y}px`;
}

export function hideContextMenu() {
  contextMenu.style.display = "none";
}

export function initContextMenu() {
  contextMenu.className = "context-menu";
  document.body.appendChild(contextMenu);

  document.addEventListener("click", hideContextMenu);
  document.addEventListener("contextmenu", hideContextMenu);
}
