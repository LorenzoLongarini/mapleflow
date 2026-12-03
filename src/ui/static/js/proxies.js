import { api } from "./api.js";
import { allTimelineClipLocations, clipMediaType } from "./clips.js";
import { $ } from "./dom.js";
import { log } from "./log.js";
import { clearPreviewContent, renderPreviewFrame } from "./preview.js";
import { state } from "./state.js";

export async function prepareAnimatedWebpProxies() {
  const pending = (state.media?.entries ?? []).filter((item) =>
    item.type === "image"
    && item.animated
    && !item.proxyRelativePath
    && !state.webpProxyPending.has(item.id)
  );
  for (const item of pending) {
    state.webpProxyPending.add(item.id);
    try {
      await generateAnimatedWebpProxy(item);
    } catch (error) {
      log(`Animated WebP "${item.name}" remains available in the editor, but its export proxy failed: ${error.message}`);
    } finally {
      state.webpProxyPending.delete(item.id);
    }
  }
}

async function prepareVideoPreviewProxies() {
  if (!state.timeline || !state.media || state.playing) return;
  const usedVideoRefs = new Set(allTimelineClipLocations()
    .filter(({ clip }) => clipMediaType(clip) === "video")
    .map(({ clip }) => clip.mediaRef));
  const pending = (state.media.entries ?? []).filter((item) =>
    item.type === "video"
    && usedVideoRefs.has(item.id)
    && !item.proxyRelativePath
    && !state.videoProxyPending.has(item.id)
    && !state.videoProxySkipped.has(item.id)
  );
  for (const item of pending) {
    if (state.playing) return;
    state.videoProxyPending.add(item.id);
    try {
      log(`Optimizing timeline preview for "${item.name}"…`);
      const result = await api("/api/tools/attach_video_preview_proxy", {
        method: "POST",
        body: JSON.stringify({ mediaRef: item.id })
      });
      if (result.skipped) {
        state.videoProxySkipped.add(item.id);
        log(`Preview proxy skipped for "${item.name}": ${result.reason ?? "original stream required"}`);
        continue;
      }
      item.proxyRelativePath = result.proxyRelativePath;
      log(`Optimized preview ready for "${item.name}".`);
      if (state.playing) state.videoProxyRefreshNeeded = true;
      else reloadTimelinePreviewMedia();
    } catch (error) {
      state.videoProxySkipped.add(item.id);
      log(`Preview optimization failed for "${item.name}"; using the original: ${error.message}`);
    } finally {
      state.videoProxyPending.delete(item.id);
    }
  }
}

export function scheduleVideoPreviewProxyPreparation(delay = 900) {
  if (state.videoProxyTimer) window.clearTimeout(state.videoProxyTimer);
  state.videoProxyTimer = window.setTimeout(() => {
    state.videoProxyTimer = null;
    if (state.playing) {
      scheduleVideoPreviewProxyPreparation(1800);
      return;
    }
    prepareVideoPreviewProxies().catch((error) => log(`Preview optimization: ${error.message}`));
  }, delay);
}

export function reloadTimelinePreviewMedia() {
  const stage = $("preview")?.querySelector(".preview-stage");
  if (!stage || state.previewStageSignature !== "timeline") return;
  if (state.playing) {
    state.videoProxyRefreshNeeded = true;
    return;
  }
  clearPreviewContent();
  renderPreviewFrame(state.currentFrame).catch((error) => log(error.message));
}

async function generateAnimatedWebpProxy(media) {
  const result = await api("/api/tools/attach_lottie_proxy", {
    method: "POST",
    body: JSON.stringify({ mediaRef: media.id })
  });
  media.proxyRelativePath = result.proxyRelativePath;
  log(`Animated WebP "${media.name}" is ready for lossless timeline export (${result.frameCount} frames).`);
}
