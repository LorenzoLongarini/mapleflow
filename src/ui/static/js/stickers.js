import { api, tool } from "./api.js";
import { $, escapeHtml } from "./dom.js";
import { log } from "./log.js";
import { importFiles, removeMediaFromUi, renderMedia } from "./mediaLibrary.js";
import { refresh } from "./refresh.js";
import { state } from "./state.js";
import {
  addAssetTemplateAt,
  addMediaToTimeline,
  makeMediaDraggable,
  makeTemplateDraggable
} from "./timelineInsert.js";
import { nameWithoutExtension, normalizePathInput } from "./util.js";

// Stickers land as a small overlay in the upper-right corner instead of
// covering the whole frame; drag/resize them in the preview afterwards.
export async function placeStickerClip(mediaRef, frame, trackIndex) {
  const addedIds = await addMediaToTimeline(mediaRef, frame, trackIndex, { preferNewLayer: true });
  if (addedIds.length) {
    await tool("set_clip_properties", {
      clipIds: addedIds,
      transform: { centerX: 0.78, centerY: 0.26, width: 0.28, height: 0.28 }
    });
    state.selectedClip = addedIds[0];
    state.selectedClips = new Set(addedIds);
  }
  return addedIds;
}

// Lottie stickers are vector JSON: FFmpeg cannot read them, so for export we
// rasterize them here (lottie-web on a canvas) and the server assembles the
// frames into a small alpha .mov proxy stored inside the project.
export async function generateLottieProxy(mediaRef) {
  if (typeof window.lottie === "undefined") return;
  const media = state.media?.entries.find((item) => item.id === mediaRef);
  if (!media || media.type !== "lottie" || media.proxyRelativePath) return;
  const response = await fetch(`/api/media/${encodeURIComponent(mediaRef)}/raw`);
  if (!response.ok) throw new Error(`Unable to load sticker data (HTTP ${response.status}).`);
  const animationData = await response.json();
  const frameRate = Math.max(1, Math.min(60, Number(animationData.fr ?? 30)));
  const inFrame = Number(animationData.ip ?? 0);
  const outFrame = Number(animationData.op ?? inFrame + frameRate * 2);
  const totalFrames = Math.max(1, Math.min(300, Math.round(outFrame - inFrame)));
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 512;
  const animation = window.lottie.loadAnimation({
    renderer: "canvas",
    loop: false,
    autoplay: false,
    animationData,
    rendererSettings: { context: canvas.getContext("2d"), clearCanvas: true }
  });
  try {
    await new Promise((resolve) => {
      animation.addEventListener?.("DOMLoaded", resolve);
      window.setTimeout(resolve, 1500);
    });
    const frames = [];
    for (let frame = 0; frame < totalFrames; frame += 1) {
      animation.goToAndStop(inFrame + frame, true);
      frames.push(canvas.toDataURL("image/png").split(",")[1]);
    }
    const result = await api("/api/tools/attach_lottie_proxy", {
      method: "POST",
      body: JSON.stringify({ mediaRef, fps: frameRate, frames })
    });
    media.proxyRelativePath = result.proxyRelativePath;
    log(`Sticker "${media.name}" is ready for export (${result.frameCount} frames).`);
  } finally {
    try { animation.destroy?.(); } catch { /* Ignore stale lottie handles. */ }
  }
}

export async function ensureLottieProxies() {
  const pending = (state.media?.entries ?? []).filter((item) => item.type === "lottie" && !item.proxyRelativePath);
  for (const item of pending) {
    await generateLottieProxy(item.id).catch((error) => log(`Sticker proxy for ${item.name} failed: ${error.message}`));
  }
}

async function importStickerFromUrl(url) {
  const name = nameWithoutExtension(url.split("/").pop()?.split("?")[0] || "Sticker");
  const result = await api("/api/tools/import_media", {
    method: "POST",
    body: JSON.stringify({ name, source: { url } })
  });
  await refresh();
  state.selectedMedia = result.mediaRef;
  renderMedia();
  generateLottieProxy(result.mediaRef).catch((error) => log(`Sticker proxy failed: ${error.message}`));
  return result;
}

let stickerPreviewsReady = false;
const stickerPreviewAnimations = [];

export function initStickerPreviews() {
  if (stickerPreviewsReady || typeof window.lottie === "undefined") return;
  stickerPreviewsReady = true;
  for (const card of document.querySelectorAll(".sticker-card[data-template-type]")) {
    const canvas = card.querySelector("canvas");
    if (!canvas) continue;
    fetch(card.dataset.templateType)
      .then((response) => response.json())
      .then((animationData) => {
        stickerPreviewAnimations.push(window.lottie.loadAnimation({
          renderer: "canvas",
          loop: true,
          autoplay: true,
          animationData,
          rendererSettings: { context: canvas.getContext("2d"), clearCanvas: true }
        }));
      })
      .catch(() => { /* Preview is decorative; the drag payload still works. */ });
  }
}

export function setStickerPreviewsPlaying(playing) {
  for (const animation of stickerPreviewAnimations) {
    try {
      if (playing) animation.play?.();
      else animation.pause?.();
    } catch { /* Ignore stale lottie handles. */ }
  }
}

const bundledStickers = [
  { name: "Subscribe", url: "/assets/lottie-subscribe.json" },
  { name: "Bell", url: "/assets/lottie-bell.json" },
  { name: "Like", url: "/assets/lottie-heart.json" },
  { name: "Arrow", url: "/assets/lottie-arrow.json" },
  { name: "Pulse", url: "/assets/lottie-pulse.json" },
  { name: "Star", url: "/assets/lottie-star.json" },
  { name: "Loader", url: "/assets/lottie-loader.json" }
];

const panelLottieAnimations = [];

function attachPanelLottiePreview(canvas, sourceUrl) {
  if (typeof window.lottie === "undefined") return;
  fetch(sourceUrl)
    .then((response) => response.json())
    .then((animationData) => {
      panelLottieAnimations.push(window.lottie.loadAnimation({
        renderer: "canvas",
        loop: true,
        autoplay: true,
        animationData,
        rendererSettings: { context: canvas.getContext("2d"), clearCanvas: true }
      }));
    })
    .catch(() => { /* Preview is decorative. */ });
}

export function destroyPanelLottiePreviews() {
  for (const animation of panelLottieAnimations.splice(0)) {
    try { animation.destroy?.(); } catch { /* Ignore stale lottie handles. */ }
  }
}

export let stickerPanelSignature = null;

function setStickerPanelStatus(message, kind = "") {
  const node = $("sticker-panel-status");
  node.hidden = !message;
  node.textContent = message ?? "";
  node.className = `hint ai-progress ${kind}`;
}

function stickerPanelCard(name, previewUrl, options = {}) {
  const card = document.createElement("div");
  card.className = "sticker-panel-card";
  card.innerHTML = [
    `<canvas width="96" height="96"></canvas>`,
    `<strong>${escapeHtml(name)}</strong>`,
    `<div class="sticker-panel-actions">`,
    `<button class="sticker-add" title="Add at the playhead (top-right overlay)">+</button>`,
    options.removable ? `<button class="sticker-remove" title="Remove from the project">&times;</button>` : "",
    `</div>`
  ].join("");
  attachPanelLottiePreview(card.querySelector("canvas"), previewUrl);
  if (options.mediaRef) makeMediaDraggable(card, options.mediaRef);
  else makeTemplateDraggable(card, { kind: "asset", type: previewUrl, name });
  return card;
}

export function renderStickerPanel() {
  const grid = $("sticker-panel-grid");
  grid.innerHTML = "";
  destroyPanelLottiePreviews();
  const inProject = (state.media?.entries ?? []).filter((item) => item.type === "lottie");
  stickerPanelSignature = inProject.map((item) => item.id).join("|");
  const projectNames = new Set(inProject.map((item) => item.name));

  if (inProject.length > 0) {
    const projectHeader = document.createElement("div");
    projectHeader.className = "media-group-label";
    projectHeader.textContent = `In this project · ${inProject.length}`;
    grid.appendChild(projectHeader);
    for (const item of inProject) {
      const card = stickerPanelCard(item.name, `/api/media/${encodeURIComponent(item.id)}/raw`, {
        removable: true,
        mediaRef: item.id
      });
      card.querySelector(".sticker-add").onclick = () => {
        placeStickerClip(item.id, state.currentFrame, undefined)
          .then(() => log(`"${item.name}" added at the playhead - drag it in the preview to reposition.`))
          .catch((error) => log(error.message));
      };
      card.querySelector(".sticker-remove").onclick = () => {
        removeMediaFromUi(item).then(renderStickerPanel).catch((error) => setStickerPanelStatus(error.message, "error"));
      };
      grid.appendChild(card);
    }
  }

  const includedHeader = document.createElement("div");
  includedHeader.className = "media-group-label";
  includedHeader.textContent = "Included";
  grid.appendChild(includedHeader);
  for (const sticker of bundledStickers.filter((entry) => !projectNames.has(entry.name))) {
    const card = stickerPanelCard(sticker.name, sticker.url);
    card.querySelector(".sticker-add").onclick = () => {
      addAssetTemplateAt(sticker.url, sticker.name, state.currentFrame, undefined)
        .then(() => {
          log(`"${sticker.name}" added at the playhead - drag it in the preview to reposition.`);
          renderStickerPanel();
        })
        .catch((error) => log(error.message));
    };
    grid.appendChild(card);
  }
}

// LottieFiles catalog search goes through a server-side proxy, so no API key is needed.
let lottieSearchLoaded = false;

export function loadPopularLottieAnimations() {
  if (lottieSearchLoaded) return;
  lottieSearchLoaded = true;
  searchLottieCatalog("").catch(() => { lottieSearchLoaded = false; });
}

async function searchLottieCatalog(query) {
  setStickerPanelStatus(query ? `Searching "${query}"…` : "Loading popular animations…");
  try {
    const payload = await api(`/api/lottie/search?q=${encodeURIComponent(query)}`);
    if (payload.error) return setStickerPanelStatus(payload.error, "error");
    renderLottieSearchResults(payload.results ?? [], query);
    setStickerPanelStatus("");
  } catch (error) {
    setStickerPanelStatus(`Search failed: ${error.message}`, "error");
  }
}

function renderLottieSearchResults(results, query) {
  const grid = $("sticker-search-results");
  grid.innerHTML = "";
  const header = document.createElement("div");
  header.className = "media-group-label";
  header.textContent = query ? `LottieFiles · "${query}" · ${results.length}` : `LottieFiles · popular · ${results.length}`;
  grid.appendChild(header);
  if (results.length === 0) {
    grid.insertAdjacentHTML("beforeend", `<div class="meta">No results. Try a different word (in English works best).</div>`);
    return;
  }
  for (const result of results) {
    const card = document.createElement("div");
    card.className = "sticker-panel-card";
    card.innerHTML = [
      result.imageUrl
        ? `<img src="${result.imageUrl}" alt="" loading="lazy" />`
        : `<canvas width="96" height="96"></canvas>`,
      `<strong title="${escapeHtml(result.name)}">${escapeHtml(result.name)}</strong>`,
      `<div class="sticker-panel-actions"><button class="sticker-add" title="Download and add at the playhead">+</button></div>`
    ].join("");
    makeTemplateDraggable(card, { kind: "asset", type: result.jsonUrl, name: result.name });
    // Static thumbnail by default; animate on hover (the CDN allows CORS).
    let hoverAnimation = null;
    card.addEventListener("mouseenter", () => {
      if (hoverAnimation || typeof window.lottie === "undefined") return;
      const image = card.querySelector("img");
      if (!image) return;
      const canvas = document.createElement("canvas");
      canvas.width = 96;
      canvas.height = 96;
      fetch(result.jsonUrl)
        .then((response) => response.json())
        .then((animationData) => {
          if (!card.matches(":hover")) return;
          image.replaceWith(canvas);
          hoverAnimation = window.lottie.loadAnimation({
            renderer: "canvas",
            loop: true,
            autoplay: true,
            animationData,
            rendererSettings: { context: canvas.getContext("2d"), clearCanvas: true }
          });
          card.addEventListener("mouseleave", () => {
            try { hoverAnimation?.destroy?.(); } catch { /* Ignore stale lottie handles. */ }
            hoverAnimation = null;
            canvas.replaceWith(image);
          }, { once: true });
        })
        .catch(() => { /* Preview stays static. */ });
    });
    card.querySelector(".sticker-add").onclick = async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = "…";
      try {
        const imported = await api("/api/tools/import_media", {
          method: "POST",
          body: JSON.stringify({ name: result.name, source: { url: result.jsonUrl } })
        });
        await refresh();
        generateLottieProxy(imported.mediaRef).catch((error) => log(`Sticker proxy failed: ${error.message}`));
        await placeStickerClip(imported.mediaRef, state.currentFrame, undefined);
        log(`"${imported.name}" added at the playhead - drag it in the preview to reposition.`);
        renderStickerPanel();
      } catch (error) {
        setStickerPanelStatus(`Download failed: ${error.message}`, "error");
      } finally {
        button.disabled = false;
        button.textContent = "+";
      }
    };
    grid.appendChild(card);
  }
}

export function initStickerPanel() {
  $("sticker-url-add").onclick = async () => {
    const url = normalizePathInput($("sticker-url-input").value);
    if (!url) return setStickerPanelStatus("Paste a lottiefiles.com link or a direct .json/.lottie URL first.", "warn");
    $("sticker-url-add").disabled = true;
    setStickerPanelStatus("Downloading…");
    try {
      const result = await importStickerFromUrl(url);
      $("sticker-url-input").value = "";
      setStickerPanelStatus(`"${result.name}" added below - press its + to place it on the timeline.`, "ok");
      renderStickerPanel();
    } catch (error) {
      setStickerPanelStatus(error.message, "error");
    } finally {
      $("sticker-url-add").disabled = false;
    }
  };
  $("sticker-url-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("sticker-url-add").click();
  });

  $("sticker-search-btn").onclick = () => searchLottieCatalog($("sticker-search-input").value.trim());
  $("sticker-search-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") $("sticker-search-btn").click();
  });

  // Drop .json/.lottie files straight onto the stickers pane.
  const stickersPane = document.querySelector('[data-panel-pane="stickers"]');
  stickersPane.addEventListener("dragover", (event) => event.preventDefault());
  stickersPane.addEventListener("drop", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const files = Array.from(event.dataTransfer?.files ?? [])
      .filter((file) => /\.(json|lottie)$/i.test(file.name));
    if (!files.length) return;
    const refs = await importFiles(files).catch((error) => { log(error.message); return []; });
    for (const ref of refs) generateLottieProxy(ref).catch(() => {});
    renderStickerPanel();
    setStickerPanelStatus(`${refs.length} sticker(s) imported - press + to place them.`, "ok");
  });
}
