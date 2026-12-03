import { api } from "./api.js";
import {
  allTimelineClipLocations,
  clipMediaType,
  findClip,
  linkedAudioClipForVisualClip
} from "./clips.js";
import { $, cssEscape } from "./dom.js";
import { log } from "./log.js";
import { mediaPreviewSrc } from "./mediaLibrary.js";
import { state } from "./state.js";
import { clipVisualHtml, TIMELINE_TRACK_LABEL_WIDTH } from "./timeline.js";
import { clamp, runConcurrent } from "./util.js";

const FILMSTRIP_TILE_PX = 72;
const FILMSTRIP_MAX_TILES = 160;
const WAVEFORM_INITIAL_WIDTH = 6400;

// Frame window of the timeline viewport (plus a margin for smooth scrolling),
// in timeline frames. Null when the timeline is not laid out yet.
function timelineViewportFrameRange(marginViewports = 0.5) {
  const timelineNode = $("timeline");
  const px = state.pxPerFrame;
  if (!timelineNode || !Number.isFinite(px) || px <= 0) return null;
  const width = Math.max(1, timelineNode.clientWidth);
  const startPx = timelineNode.scrollLeft - TIMELINE_TRACK_LABEL_WIDTH - width * marginViewports;
  const endPx = timelineNode.scrollLeft - TIMELINE_TRACK_LABEL_WIDTH + width * (1 + marginViewports);
  return { start: Math.max(0, startPx / px), end: Math.max(0, endPx / px) };
}

// Fixed-width tiles across the clip, materializing only the ones near the
// viewport. Long clips at deep zoom would otherwise need thousands of tiles
// (or, previously, stretch a handful of frames across the whole clip).
export function filmstripTileLayout(clip) {
  const px = state.pxPerFrame;
  const fps = Math.max(1, state.timeline?.fps ?? 30);
  const clipWidthPx = Math.max(1, clip.durationFrames * px);
  const tileCount = Math.max(1, Math.ceil(clipWidthPx / FILMSTRIP_TILE_PX));
  const tileWidthPx = clipWidthPx / tileCount;
  let first = 0;
  let last = tileCount - 1;
  const viewport = timelineViewportFrameRange();
  if (viewport) {
    const visStartPx = (viewport.start - clip.startFrame) * px;
    const visEndPx = (viewport.end - clip.startFrame) * px;
    first = clamp(Math.floor(visStartPx / tileWidthPx), 0, tileCount - 1);
    last = clamp(Math.ceil(visEndPx / tileWidthPx), 0, tileCount - 1);
  }
  if (last - first + 1 > FILMSTRIP_MAX_TILES) last = first + FILMSTRIP_MAX_TILES - 1;
  const tiles = [];
  for (let index = first; index <= last; index += 1) {
    const clipFrame = ((index + 0.5) * tileWidthPx) / px;
    const sourceSeconds = ((clip.trimStartFrame ?? 0) + clipFrame * (clip.speed ?? 1)) / fps;
    tiles.push({ leftPx: index * tileWidthPx, widthPx: tileWidthPx, sourceSeconds });
  }
  const tileSourceSeconds = ((tileWidthPx / px) * (clip.speed ?? 1)) / fps;
  return { tiles, tileSourceSeconds, windowKey: `${first}-${last}-${Math.round(tileWidthPx)}` };
}

export function nearestFilmstripFrame(frames, targetSeconds) {
  const timed = frames.filter((frame) => Number.isFinite(frame.timestamp));
  if (timed.length === 0) return frames[0];
  return timed.reduce((nearest, frame) =>
    Math.abs(frame.timestamp - targetSeconds) < Math.abs(nearest.timestamp - targetSeconds) ? frame : nearest);
}

export async function loadThumbnailsLazy() {
  if (!state.media) return;
  const pending = state.media.entries.filter(
    (item) => !["image", "lottie"].includes(item.type)
      && !state.thumbCache.has(item.id)
      && !state.waveCache.has(item.id)
      && !state.thumbnailPending.has(item.id)
  );
  if (!pending.length) return;
  pending.forEach((item) => state.thumbnailPending.add(item.id));
  await runConcurrent(pending, 3, async (item) => {
    try {
      const inspected = await api("/api/tools/inspect_media", {
        method: "POST",
        body: JSON.stringify({
          mediaRef: item.id,
          maxFrames: 1,
          includeVisual: item.type !== "audio",
          includeWaveform: item.type === "audio" || Boolean(item.hasAudio),
          ...((item.type === "audio" || item.hasAudio)
            ? { waveformWidth: WAVEFORM_INITIAL_WIDTH, waveformHeight: 128 }
            : {})
        })
      });
      const frames = Array.isArray(inspected.visual)
        ? inspected.visual
          .filter((frame) => frame?.base64)
          .map((frame) => ({
            data: frame.base64,
            mime: frame.mediaType ?? frame.mimeType ?? "image/jpeg",
            timestamp: Number(frame.timestamp ?? 0)
          }))
        : [];
      if (frames.length > 0) {
        state.thumbCache.set(item.id, { ...frames[0], frames });
      } else {
        state.thumbCache.set(item.id, null);
      }
      if (inspected.waveform?.base64) {
        const waveform = {
          data: inspected.waveform.base64,
          mime: inspected.waveform.mediaType ?? inspected.waveform.mimeType ?? "image/png",
          width: Number(inspected.waveform.width ?? 3200)
        };
        if (Number(state.waveCache.get(item.id)?.width ?? 0) < waveform.width) state.waveCache.set(item.id, waveform);
      }
    } catch {
      state.thumbCache.set(item.id, null);
    } finally {
      state.thumbnailPending.delete(item.id);
      updateThumbnails();
    }
  });
  scheduleDetailedTimelineThumbnails();
  window.setTimeout(() => loadWaveformsLazy().catch((error) => log(error.message)), 450);
}

export function scheduleDetailedTimelineThumbnails() {
  if (state.detailedThumbnailTimer) window.clearTimeout(state.detailedThumbnailTimer);
  if (!state.timeline) return;
  state.detailedThumbnailTimer = window.setTimeout(() => {
    state.detailedThumbnailTimer = null;
    loadDetailedTimelineThumbnails().catch((error) => log(`timeline frames: ${error.message}`));
  }, 180);
}

const FILMSTRIP_MAX_CACHED_FRAMES = 700;
const FILMSTRIP_MAX_TARGETS_PER_PASS = 96;

function filmstripBucketKey(targetSeconds, tolerance) {
  return `${tolerance.toFixed(2)}:${Math.round(targetSeconds / Math.max(0.01, tolerance))}`;
}

// Fetch the frames the visible filmstrip tiles actually need, at the density
// the current zoom asks for. Frames accumulate in thumbCache keyed by their
// source timestamp, so zooming in only fetches what is still missing.
async function loadDetailedTimelineThumbnails() {
  if (!state.timeline || !state.media) return;
  const wantedByMedia = new Map();
  for (const { clip } of allTimelineClipLocations()) {
    if (clipMediaType(clip) !== "video") continue;
    const media = state.media.entries.find((item) => item.id === clip.mediaRef);
    if (!media || state.thumbnailPending.has(media.id)) continue;
    const layout = filmstripTileLayout(clip);
    const entry = wantedByMedia.get(media.id) ?? { media, targets: new Set(), tolerance: Infinity };
    // Never finer than half a source frame: denser requests would only yield
    // duplicates of the same decoded frames.
    const minTolerance = Math.max(0.05, media.sourceFPS ? 0.5 / media.sourceFPS : 0);
    entry.tolerance = Math.min(entry.tolerance, Math.max(minTolerance, layout.tileSourceSeconds / 2));
    for (const tile of layout.tiles) entry.targets.add(Number(tile.sourceSeconds.toFixed(3)));
    wantedByMedia.set(media.id, entry);
  }

  const pending = [...wantedByMedia.values()]
    .map(({ media, targets, tolerance }) => {
      const cachedTimestamps = (state.thumbCache.get(media.id)?.frames ?? [])
        .map((frame) => frame.timestamp)
        .filter(Number.isFinite);
      const requested = state.filmstripRequested.get(media.id) ?? new Set();
      const missing = [...targets]
        .sort((a, b) => a - b)
        .filter((target) =>
          !requested.has(filmstripBucketKey(target, tolerance)) &&
          !cachedTimestamps.some((timestamp) => Math.abs(timestamp - target) <= tolerance))
        .slice(0, FILMSTRIP_MAX_TARGETS_PER_PASS);
      return { media, missing, tolerance };
    })
    .filter(({ missing }) => missing.length > 0);
  if (pending.length === 0) return;

  await runConcurrent(pending, 1, async ({ media, missing, tolerance }) => {
    state.thumbnailPending.add(media.id);
    const requested = state.filmstripRequested.get(media.id) ?? new Set();
    state.filmstripRequested.set(media.id, requested);
    try {
      // Contiguous runs of missing tiles become one extraction request each;
      // requests are capped at the server's 48-frame limit.
      const spans = [];
      for (const target of missing) {
        const span = spans.at(-1);
        if (span && target - span.targets.at(-1) <= tolerance * 6 && span.targets.length < 48) {
          span.targets.push(target);
        } else {
          spans.push({ targets: [target] });
        }
      }
      for (const span of spans) {
        // Mark before requesting so a failed seek near EOF is not retried on
        // every schedule tick.
        span.targets.forEach((target) => requested.add(filmstripBucketKey(target, tolerance)));
        const inspected = await api("/api/tools/inspect_media", {
          method: "POST",
          body: JSON.stringify({
            mediaRef: media.id,
            startSeconds: Math.max(0, span.targets[0] - tolerance),
            endSeconds: span.targets.at(-1) + tolerance,
            maxFrames: span.targets.length,
            maxDimension: 240,
            includeVisual: true,
            includeWaveform: false
          })
        });
        const fresh = Array.isArray(inspected.visual)
          ? inspected.visual
            .filter((frame) => frame?.base64)
            .map((frame) => ({
              data: frame.base64,
              mime: frame.mediaType ?? frame.mimeType ?? "image/jpeg",
              timestamp: Number(frame.timestamp ?? 0)
            }))
          : [];
        if (fresh.length > 0) mergeFilmstripFrames(media.id, fresh);
      }
    } finally {
      state.thumbnailPending.delete(media.id);
      updateThumbnails();
    }
  });
  // Another pass may still be needed (targets beyond the per-pass cap).
  scheduleDetailedTimelineThumbnails();
}

export function refreshTimelineFilmstrips() {
  document.querySelectorAll(".clip[data-media-ref]").forEach((node) => {
    const type = node.dataset.type;
    if (type !== "video" && type !== "image") return;
    const clip = findClip(node.dataset.clipId);
    const visual = node.querySelector(".clip-filmstrip");
    if (!clip || !visual) return;
    const windowKey = filmstripTileLayout(clip).windowKey;
    if (visual.dataset.tileWindow === windowKey) return;
    visual.outerHTML = clipVisualHtml(clip, type);
  });
}

function mergeFilmstripFrames(mediaRef, fresh) {
  const cached = state.thumbCache.get(mediaRef);
  const merged = [...(cached?.frames ?? []), ...fresh]
    .filter((frame) => frame?.data)
    .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    .filter((frame, index, all) =>
      index === 0 || !Number.isFinite(frame.timestamp) || Math.abs(frame.timestamp - all[index - 1].timestamp) > 0.015);
  // Older/denser levels are thinned evenly so memory stays bounded.
  const step = Math.ceil(merged.length / FILMSTRIP_MAX_CACHED_FRAMES);
  const frames = step > 1 ? merged.filter((_, index) => index % step === 0) : merged;
  state.thumbCache.set(mediaRef, { ...frames[0], frames });
}

async function loadWaveformsLazy() {
  if (!state.media) return;
  const pending = state.media.entries
    .filter((item) => (item.type === "audio" || item.hasAudio)
      && !state.waveformPending.has(item.id)
      && !state.thumbnailPending.has(item.id))
    .map((item) => ({ item, width: desiredWaveformWidth(item.id) }))
    .filter(({ item, width }) => Number(state.waveCache.get(item.id)?.width ?? 0) < width);
  pending.forEach(({ item }) => state.waveformPending.add(item.id));
  await runConcurrent(pending, 1, async ({ item, width }) => {
    try {
      const inspected = await api("/api/tools/inspect_media", {
        method: "POST",
        body: JSON.stringify({
          mediaRef: item.id,
          maxFrames: 1,
          includeVisual: false,
          includeWaveform: true,
          waveformWidth: width,
          waveformHeight: 128
        })
      });
      if (inspected.waveform?.base64) {
        state.waveCache.set(item.id, {
          data: inspected.waveform.base64,
          mime: inspected.waveform.mediaType ?? inspected.waveform.mimeType ?? "image/png",
          width: Number(inspected.waveform.width ?? width)
        });
      }
    } catch {
      // Waveforms are optional decoration; keep the media usable when decoding fails.
    } finally {
      state.waveformPending.delete(item.id);
      updateThumbnails();
    }
  });
}

function updateThumbnails() {
  // Update media library thumbnails
  document.querySelectorAll(".media-item[data-media-id]").forEach((node) => {
    const placeholder = node.querySelector(".media-thumb-placeholder");
    if (placeholder) {
      const src = mediaPreviewSrc(node.dataset.mediaId);
      if (src) {
        const img = document.createElement("img");
        img.className = "media-thumb-preview";
        img.src = src;
        img.alt = "";
        placeholder.replaceWith(img);
      }
    }
  });
  // Update timeline clip backgrounds
  document.querySelectorAll(".clip[data-media-ref]").forEach((node) => {
    const mediaRef = node.dataset.mediaRef;
    const type = node.dataset.type;
    if (!mediaRef) return;
    const clip = findClip(node.dataset.clipId);
    const visual = node.querySelector(".clip-filmstrip, .clip-waveform, .clip-visual-placeholder");
    if (!clip || !visual) return;
    if (type === "audio") {
      const wave = state.waveCache.get(mediaRef);
      if (wave?.data && (!visual.classList.contains("clip-waveform") || Number(visual.dataset.waveWidth ?? 0) < Number(wave.width ?? 0))) {
        visual.outerHTML = clipVisualHtml(clip, type);
      }
    } else if (type === "video" || type === "image") {
      const thumb = state.thumbCache.get(mediaRef);
      const cachedFrameCount = thumb?.frames?.length ?? (thumb?.data ? 1 : 0);
      if (thumb?.data && (!visual.classList.contains("clip-filmstrip") || Number(visual.dataset.frameCount) !== cachedFrameCount)) {
        visual.outerHTML = clipVisualHtml(clip, type);
      }
      const linkedAudio = type === "video" ? linkedAudioClipForVisualClip(clip) : null;
      const audioPlaceholder = node.querySelector(".av-clip-waveform-placeholder");
      const audioWave = node.querySelector(".av-clip-waveform");
      const wave = linkedAudio ? state.waveCache.get(linkedAudio.mediaRef) : null;
      if (wave?.data && audioPlaceholder) {
        audioPlaceholder.outerHTML = `<img class="av-clip-waveform" data-wave-width="${wave.width ?? 3200}" src="data:${wave.mime};base64,${wave.data}" alt="" />`;
      } else if (wave?.data && audioWave && Number(audioWave.dataset.waveWidth ?? 0) < Number(wave.width ?? 0)) {
        audioWave.outerHTML = `<img class="av-clip-waveform" data-wave-width="${wave.width ?? 3200}" src="data:${wave.mime};base64,${wave.data}" alt="" />`;
      }
    }
  });
}

function desiredWaveformWidth(mediaRef) {
  const clipWidths = [...document.querySelectorAll(`.clip[data-media-ref="${cssEscape(mediaRef)}"]`)]
    .map((node) => Math.max(1, Number.parseFloat(node.style.width) || node.getBoundingClientRect().width));
  const cssWidth = Math.max(800, ...clipWidths);
  const requested = Math.max(
    WAVEFORM_INITIAL_WIDTH,
    Math.ceil(cssWidth * Math.max(1, window.devicePixelRatio || 1))
  );
  return [1600, 3200, 6400, 12800, 25600, 32000].find((bucket) => bucket >= requested) ?? 32000;
}

export function scheduleAdaptiveWaveforms() {
  if (state.waveformTimer) window.clearTimeout(state.waveformTimer);
  state.waveformTimer = window.setTimeout(() => {
    state.waveformTimer = null;
    loadWaveformsLazy().catch((error) => log(`waveform: ${error.message}`));
  }, 60);
}
