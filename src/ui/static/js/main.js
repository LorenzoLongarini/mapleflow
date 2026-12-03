import { initAiWorkspaceTabs } from "./aiWorkspace.js";
import { api, tool } from "./api.js";
import { initAudioCleanup } from "./audioCleanup.js";
import { initCaptions } from "./captions.js";
import { initClipActions } from "./clipActions.js";
import { initContextMenu } from "./contextMenu.js";
import { $ } from "./dom.js";
import { initEffectControls } from "./effects.js";
import { initExport } from "./export.js";
import { initGeneration } from "./generation.js";
import { initInfoButtons, initInspectorTabs } from "./inspector.js";
import { initInspectorControls } from "./inspectorControls.js";
import { hideGlobalLoader, showGlobalLoader, withGlobalLoader } from "./loader.js";
import { initActivityLog, log } from "./log.js";
import { initMaskControls } from "./mask.js";
import { initMediaLibrary } from "./mediaLibrary.js";
import { initLibraryTabs, initPanelResize, initPanelTabs } from "./panels.js";
import { initTransport } from "./playback.js";
import { initPreviewGrid, initPreviewSizing } from "./preview.js";
import { initPreviewCropEditing } from "./previewCrop.js";
import { initProjectControls, showProjectGate } from "./project.js";
import { refresh } from "./refresh.js";
import { initSelectionControls } from "./selection.js";
import { initProjectFormat } from "./settings.js";
import { initKeyboardShortcuts } from "./shortcuts.js";
import { initSoundPanel } from "./sounds.js";
import { state } from "./state.js";
import { initStickerPanel } from "./stickers.js";
import { initTextControls } from "./text.js";
import { initTimelineLibraryDrag } from "./timelineInsert.js";
import { initTimelineViewport } from "./timelineView.js";
import { initTrackControls } from "./tracks.js";
import { initTransitionControls } from "./transitionPanel.js";
import { initTrimModes } from "./trim.js";
import { initWhisperModels } from "./whisperModels.js";

// Some of these register listeners on shared targets (document, the blur
// radius slider), and those fire in registration order.
initPreviewCropEditing();
initTransport();
initActivityLog();
initTimelineViewport();
initProjectFormat();
initInfoButtons();
initGeneration();
initAudioCleanup();
initWhisperModels();
initCaptions();
initProjectControls();
initMediaLibrary();
initPreviewGrid();
initTrackControls();
initTextControls();
initStickerPanel();
initSoundPanel();
initTransitionControls();
initClipActions();
initSelectionControls();
initMaskControls();
initEffectControls();
initInspectorControls();
initTrimModes();
initExport();
initKeyboardShortcuts();
initContextMenu();
initTimelineLibraryDrag();
initLibraryTabs();
initPanelTabs();
initAiWorkspaceTabs();
initPanelResize();
initInspectorTabs();
initPreviewSizing();

$("refresh").onclick = () => withGlobalLoader("Refreshing project…", refresh).catch((error) => log(error.message));
$("undo").onclick = () => tool("undo");

document.addEventListener("dragover", (event) => event.preventDefault());
document.addEventListener("drop", (event) => event.preventDefault());

// Auto-refresh when the project changes externally (MCP / LLM agent edits):
// poll the revision counter and re-render when it moves.
window.setInterval(async () => {
  if (document.hidden || state.playing || state.clipDrag || state.previewTextDrag || state.maskDrag) return;
  if (state.pendingLocalEdits > 0) return;
  const editsBefore = state.localEditSerial;
  try {
    const info = await api("/api/project");
    // An edit made here while the question was in flight explains the new revision.
    if (state.pendingLocalEdits > 0 || state.localEditSerial !== editsBefore) return;
    if (state.project && info.revision !== undefined && info.revision !== state.project.revision) {
      await withGlobalLoader("Reloading project changes…", refresh);
      log("Project updated externally (agent/MCP) - view refreshed.");
    }
  } catch { /* Server may be restarting; the next tick retries. */ }
}, 2500);

showGlobalLoader("Loading MapleFlow…");
refresh()
  .then(() => showProjectGate())
  .catch((error) => log(error.message))
  .finally(hideGlobalLoader);
