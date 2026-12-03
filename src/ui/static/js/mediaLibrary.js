import { api, tool } from "./api.js";
import { allTimelineClipLocations } from "./clips.js";
import { $, escapeHtml } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { previewMedia } from "./preview.js";
import { refresh } from "./refresh.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import {
  addMediaToTimeline,
  appendTargetForMedia,
  defaultAddTargetForMedia,
  insertVideoAtPlayhead
} from "./timelineInsert.js";
import {
  fileToBase64,
  formatDuration,
  mimeTypeForFile,
  nameWithoutExtension,
  normalizePathInput
} from "./util.js";

export function mediaPreviewSrc(id) {
  const thumb = state.thumbCache.get(id);
  if (thumb?.data) return `data:${thumb.mime};base64,${thumb.data}`;
  const wave = state.waveCache.get(id);
  if (wave?.data) return `data:${wave.mime};base64,${wave.data}`;
  const media = state.media?.entries.find((item) => item.id === id);
  if (media?.type === "image") return `/api/media/${encodeURIComponent(id)}/raw`;
  return null;
}

const mediaGroups = [
  ["video", "Video"],
  ["audio", "Audio"],
  ["image", "Images"],
  ["lottie", "Stickers"]
];

export function renderMedia() {
  const list = $("media-list");
  list.innerHTML = "";
  const grouped = new Set();
  for (const [type, label] of mediaGroups) {
    const items = state.media.entries.filter((item) => item.type === type);
    if (items.length === 0) continue;
    appendMediaGroup(list, label, items);
    items.forEach((item) => grouped.add(item.id));
  }
  const rest = state.media.entries.filter((item) => !grouped.has(item.id));
  if (rest.length > 0) appendMediaGroup(list, "Other", rest);
  if (state.media.entries.length === 0) {
    list.innerHTML = `<div class="media-empty">No media yet.<br />Drop files here or choose Import media.</div>`;
  }
}

function appendMediaGroup(list, label, items) {
  const header = document.createElement("div");
  header.className = "media-group-label";
  header.textContent = `${label} · ${items.length}`;
  list.appendChild(header);
  for (const item of items) list.appendChild(buildMediaNode(item));
}

function buildMediaNode(item) {
  const previewSrc = mediaPreviewSrc(item.id);
  const thumbHtml = previewSrc
    ? `<img class="media-thumb-preview" src="${previewSrc}" alt="" />`
    : `<div class="media-thumb-placeholder">${mediaTypeAbbr(item.type)}</div>`;
  const statusHtml = item.status === "offline" ? `<span class="media-status offline">OFFLINE</span>` : "";
  const node = document.createElement("div");
  node.className = `media-item ${state.selectedMedia === item.id ? "selected" : ""}`;
  node.dataset.mediaId = item.id;
  node.tabIndex = 0;
  node.setAttribute("role", "button");
  node.draggable = true;
  const typeLabel = item.animated && item.type === "image" ? "animated WebP" : item.type;
  node.innerHTML = `${thumbHtml}<div class="media-item-info"><strong>${escapeHtml(item.name)}</strong><div class="meta"><span class="media-badge ${item.type}">${typeLabel}</span>${statusHtml}${formatDuration(item.duration)}</div></div><div class="media-item-actions"><button class="media-add" type="button" title="Insert at the timeline cursor">+</button><button class="media-remove" type="button" title="Remove from this project (also removes its clips)">&times;</button></div>`;
  node.querySelector(".media-add").onclick = (event) => {
    event.stopPropagation();
    if (item.type === "video") {
      insertVideoAtPlayhead(item.id).catch((error) => log(error.message));
      return;
    }
    const target = appendTargetForMedia(item.id);
    addMediaToTimeline(item.id, target.frame, target.trackIndex).catch((error) => log(error.message));
  };
  node.querySelector(".media-remove").onclick = (event) => {
    event.stopPropagation();
    removeMediaFromUi(item).catch((error) => log(error.message));
  };
  node.onclick = () => {
    state.selectedMedia = item.id;
    state.selectedClip = null;
    renderMedia();
    renderTimeline();
    renderSelection();
    previewMedia(item).catch((error) => log(error.message));
  };
  node.onkeydown = (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      node.click();
    }
  };
  node.ondragstart = (event) => {
    event.dataTransfer?.setData("application/x-mapleflow-media", item.id);
    event.dataTransfer?.setData("text/plain", item.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
  };
  return node;
}

export function mediaTypeAbbr(type) {
  const map = { video: "VID", audio: "AUD", image: "IMG", lottie: "LOT", text: "TXT" };
  return map[type] ?? type.slice(0, 3).toUpperCase();
}

export async function importFiles(files) {
  const imported = [];
  for (const file of files) {
    if (file.size > 256 * 1024 * 1024) {
      log(`Import skipped (file over 256 MB): ${file.name}. Use the desktop media picker for large files.`);
      continue;
    }
    try {
      const bytes = await fileToBase64(file);
      const result = await api("/api/tools/import_media", {
        method: "POST",
        body: JSON.stringify({
          name: nameWithoutExtension(file.name),
          source: {
            bytes,
            mimeType: mimeTypeForFile(file)
          }
        })
      });
      imported.push(result.mediaRef);
      log(`Imported: ${file.name}`);
    } catch (error) {
      log(`Import failed for ${file.name}: ${error.message}`);
    }
  }
  await refresh();
  return imported;
}

async function importPaths(paths) {
  const imported = [];
  for (const sourcePath of paths.map(normalizePathInput).filter(Boolean)) {
    try {
      const result = await api("/api/tools/import_media", {
        method: "POST",
        body: JSON.stringify({
          name: nameWithoutExtension(sourcePath.split(/[\\/]/).pop() ?? sourcePath),
          source: { path: sourcePath }
        })
      });
      imported.push(result.mediaRef);
      log(`Imported: ${sourcePath}`);
    } catch (error) {
      log(`Import failed for ${sourcePath}: ${error.message}`);
    }
  }
  await refresh();
  return imported;
}

export async function removeMediaFromUi(item) {
  const usedBy = allTimelineClipLocations().filter(({ clip }) => clip.mediaRef === item.id).length;
  const message = usedBy > 0
    ? `Remove "${item.name}" from the project? ${usedBy} clip(s) on the timeline will be deleted too.`
    : `Remove "${item.name}" from the project?`;
  if (!window.confirm(message)) return;
  await tool("delete_media", { assetIds: [item.id] });
  state.thumbCache.delete(item.id);
  state.waveCache.delete(item.id);
  if (state.selectedMedia === item.id) state.selectedMedia = null;
  state.selectedClip = null;
  state.selectedClips = new Set();
  // `tool` already refreshes one coherent project snapshot. A second refresh
  // here used to race its result and could briefly restore a just-deleted
  // asset or clip in the Media/timeline panes.
  renderMedia();
  renderSelection();
}

async function relinkSelectedMediaFromUi() {
  if (!state.selectedMedia) return log("Select media first.");
  if (!window.mapleFlowDesktop?.chooseMediaFiles) return log("Relink is available from the Windows desktop app.");
  const [sourcePath] = await window.mapleFlowDesktop.chooseMediaFiles();
  if (!sourcePath) return;
  const result = await tool("relink_media", { mediaRef: state.selectedMedia, path: sourcePath });
  state.videoProxySkipped.delete(result.mediaRef);
  log(`relink: ${result.mediaRef} -> ${sourcePath}`);
  return result;
}

export function initMediaLibrary() {
  $("relink-media").onclick = () => relinkSelectedMediaFromUi().catch((error) => log(error.message));
  $("choose-files").onclick = async () => {
    if (window.mapleFlowDesktop?.chooseMediaFiles) {
      const paths = await window.mapleFlowDesktop.chooseMediaFiles();
      if (paths.length) await importPaths(paths).catch((error) => log(error.message));
      return;
    }
    $("file-picker").click();
  };
  $("file-picker").onchange = async () => {
    const files = Array.from($("file-picker").files ?? []);
    $("file-picker").value = "";
    if (files.length) await importFiles(files).catch((error) => log(error.message));
  };

  $("add-selected").onclick = () => {
    if (!state.selectedMedia) return log("Select media first.");
    const media = state.media.entries.find((item) => item.id === state.selectedMedia);
    if (media?.type === "video") return insertVideoAtPlayhead(state.selectedMedia);
    const target = defaultAddTargetForMedia(state.selectedMedia);
    return addMediaToTimeline(state.selectedMedia, target.frame, target.trackIndex);
  };

  document.querySelector(".media-panel").addEventListener("dragover", (event) => {
    event.preventDefault();
    document.querySelector(".media-panel").classList.add("drag-over");
  });
  document.querySelector(".media-panel").addEventListener("dragleave", () => {
    document.querySelector(".media-panel").classList.remove("drag-over");
  });
  document.querySelector(".media-panel").addEventListener("drop", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    document.querySelector(".media-panel").classList.remove("drag-over");
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length) await importFiles(files).catch((error) => log(error.message));
  });
}
