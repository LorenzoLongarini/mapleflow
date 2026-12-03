import { tool } from "./api.js";
import {
  copySelectedClips,
  cutAtPlayheadFromUi,
  duplicateSelectedClips,
  pasteClipsAt,
  removeClipsFromUi
} from "./clipActions.js";
import { hideContextMenu } from "./contextMenu.js";
import { $ } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { renderMedia } from "./mediaLibrary.js";
import { seekToFrame, togglePlayback } from "./playback.js";
import { cancelPreviewCropEditing } from "./previewCrop.js";
import {
  createProjectFromUi,
  openProjectFromUi,
  saveProjectAsFromUi,
  saveProjectFromUi
} from "./project.js";
import {
  actionTargetClipIds,
  toggleSelectedClipGroupingFromUi,
  ungroupSelectedClipsFromUi
} from "./selection.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { setTrimMode } from "./trim.js";
import { setWhisperModelModal } from "./whisperModels.js";

export function initKeyboardShortcuts() {
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("whisper-model-modal").hidden) {
      event.preventDefault();
      setWhisperModelModal(false);
      return;
    }
    if (event.key === "Escape" && state.cropEditing) {
      event.preventDefault();
      cancelPreviewCropEditing();
      return;
    }
    const tag = document.activeElement?.tagName?.toLowerCase();
    if (tag === "input" || tag === "textarea") return;
    const key = event.key.toLowerCase();
    if (event.key === " " || event.code === "Space") {
      event.preventDefault();
      togglePlayback();
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && ["1", "2", "3", "4"].includes(event.key)) {
      event.preventDefault();
      setTrimMode(["normal", "ripple", "roll", "slip"][Number(event.key) - 1]);
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && key === "c") {
      event.preventDefault();
      cutAtPlayheadFromUi().catch((e) => log(e.message));
      return;
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const step = event.shiftKey ? Math.max(1, state.timeline?.fps ?? 30) : 1;
      seekToFrame(state.currentFrame + (event.key === "ArrowRight" ? step : -step));
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      seekToFrame(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      seekToFrame(Math.max(0, (state.timeline?.totalFrames ?? 1) - 1));
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      const ids = actionTargetClipIds();
      if (ids.length > 0) {
        event.preventDefault();
        removeClipsFromUi(ids).catch((e) => log(e.message));
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "n") {
      event.preventDefault();
      createProjectFromUi().catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "o") {
      event.preventDefault();
      openProjectFromUi().catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "a") {
      event.preventDefault();
      if (state.timeline) {
        state.selectedClips = new Set(state.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)));
        state.selectedClip = state.timeline.tracks.flatMap((t) => t.clips)[0]?.id ?? null;
        renderTimeline();
        renderSelection();
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && key === "g") {
      event.preventDefault();
      ungroupSelectedClipsFromUi().catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "g") {
      event.preventDefault();
      toggleSelectedClipGroupingFromUi().catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "z") {
      event.preventDefault();
      tool("undo").catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "c") {
      event.preventDefault();
      copySelectedClips();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "x") {
      event.preventDefault();
      const ids = actionTargetClipIds();
      if (!ids.length) return log("Select or hover a clip to cut first.");
      copySelectedClips();
      removeClipsFromUi(ids).catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "v") {
      event.preventDefault();
      pasteClipsAt(state.currentFrame).catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "d") {
      event.preventDefault();
      duplicateSelectedClips().catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && key === "s") {
      event.preventDefault();
      saveProjectAsFromUi().catch((e) => log(e.message));
      return;
    }
    if ((event.ctrlKey || event.metaKey) && key === "s") {
      event.preventDefault();
      saveProjectFromUi().catch((e) => log(e.message));
      return;
    }
    if (event.key === "Escape") {
      state.selectedClip = null;
      state.selectedMedia = null;
      state.selectedClips = new Set();
      state.multiSelectMode = false;
      hideContextMenu();
      renderMedia();
      renderTimeline();
      renderSelection();
    }
  });
}
