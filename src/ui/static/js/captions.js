import { setAiProgress } from "./aiWorkspace.js";
import { api, tool } from "./api.js";
import { clipMediaType, findClip, findClipLocation } from "./clips.js";
import { $, cssEscape } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { setCurrentFrame } from "./playback.js";
import { refresh } from "./refresh.js";
import { selectedClipIds } from "./selection.js";
import { renderSettings } from "./settings.js";
import { state } from "./state.js";
import { markNewTimelineClips, renderTimeline, revealTimelineClip } from "./timeline.js";
import { safeTrackForMedia } from "./timelineInsert.js";

async function transcribeSelectedMediaFromUi() {
  const selectedClip = state.selectedClip ? findClip(state.selectedClip) : null;
  const mediaRef = selectedClip?.mediaRef ?? state.selectedMedia;
  if (!mediaRef) return log("Select a timeline clip or a video/audio media item first.");
  const language = $("transcript-language").value.trim();
  const clipType = selectedClip ? clipMediaType(selectedClip) : null;
  const timelineClipIds = selectedClip
    ? selectedClipIds().filter((id) => ["video", "audio"].includes(clipMediaType(findClip(id))))
    : [];
  const clipTiming = selectedClip && timelineClipIds.length === 0 && (clipType === "video" || clipType === "audio")
    ? {
        startSeconds: (selectedClip.trimStartFrame ?? 0) / state.timeline.fps,
        durationSeconds: (selectedClip.durationFrames * (selectedClip.speed ?? 1)) / state.timeline.fps,
        timelineOffsetSeconds: selectedClip.startFrame / state.timeline.fps
      }
    : {};
  let polling = true;
  const pollingTask = (async () => {
    while (polling) {
      try {
        const progress = await api("/api/transcription/progress");
        if (Number.isFinite(progress.percent)) setAiProgress("", "", progress.percent);
      } catch { /* The transcription request remains authoritative. */ }
      await new Promise((resolve) => window.setTimeout(resolve, 450));
    }
  })();
  try {
    const transcript = await tool("get_transcript", {
      mediaRef,
      ...(timelineClipIds.length ? { clipIds: timelineClipIds } : {}),
      ...(clipTiming.startSeconds !== undefined ? { startSeconds: clipTiming.startSeconds } : {}),
      ...(clipTiming.durationSeconds !== undefined ? { durationSeconds: clipTiming.durationSeconds } : {}),
      ...(language ? { language } : {})
    });
    state.lastTranscript = {
      ...transcript,
      timelineOffsetSeconds: Number(transcript.timelineOffsetSeconds ?? clipTiming.timelineOffsetSeconds ?? 0)
    };
    log(`transcript: ${transcript.segmentCount ?? 0} segments`);
  } finally {
    polling = false;
    await pollingTask;
  }
}

async function addCaptionsFromTranscriptFromUi() {
  if (!state.lastTranscript?.segments?.length) return log("Run Transcribe first.");
  const offset = Number(state.lastTranscript.timelineOffsetSeconds ?? 0);
  const entries = captionEntriesFromTranscript(
    state.lastTranscript.segments,
    offset,
    Math.max(1, state.timeline?.fps ?? 30)
  );
  if (!entries.length) return log("The transcription did not contain usable timed text.");
  const firstFrame = Math.min(...entries.map((entry) => entry.startFrame));
  const lastFrame = Math.max(...entries.map((entry) => entry.startFrame + entry.durationFrames));
  const trackIndex = await safeTrackForMedia(
    { type: "text" },
    firstFrame,
    Math.max(1, lastFrame - firstFrame),
    undefined,
    false
  );
  const result = await tool("add_captions", {
    entries,
    trackIndex,
    replaceExisting: false,
    mediaName: "Generated subtitles",
    fontSize: Math.max(32, Math.round(state.timeline.height / 22)),
    color: "#ffffff",
    alignment: "center",
    transform: { centerX: 0.5, centerY: 0.84, width: 0.84, height: 0.18 }
  });
  const firstCaption = result.addedClipIds?.[0];
  if (firstCaption && !findClip(firstCaption)) await refresh();
  if (firstCaption && findClip(firstCaption)) {
    state.selectedMedia = null;
    state.selectedClip = firstCaption;
    state.selectedClips = new Set([firstCaption]);
    const caption = findClip(firstCaption);
    const captionLocation = findClipLocation(firstCaption);
    if (captionLocation) state.activeTrackId = state.timeline.tracks[captionLocation.trackIndex]?.id ?? state.activeTrackId;
    setCurrentFrame(caption.startFrame);
    renderTimeline();
    renderSelection();
    revealTimelineClip(firstCaption);
  } else if (firstCaption) {
    throw new Error("The captions were saved, but the timeline did not return them after refresh.");
  }
  if (result.mediaRef) {
    document.querySelector(`.media-item[data-media-id="${cssEscape(result.mediaRef)}"]`)?.scrollIntoView({ block: "nearest" });
  }
}

function captionTextChunks(text, maxCharacters = 44, maxWords = 8) {
  const words = String(text ?? "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const chunks = [];
  let current = [];
  for (const word of words) {
    const nextLength = [...current, word].join(" ").length;
    if (current.length > 0 && (current.length >= maxWords || nextLength > maxCharacters)) {
      chunks.push(current.join(" "));
      current = [word];
    } else {
      current.push(word);
    }
  }
  if (current.length) chunks.push(current.join(" "));
  return chunks;
}

function captionEntriesFromTranscript(segments, timelineOffsetSeconds, fps) {
  const offset = Number.isFinite(timelineOffsetSeconds) ? timelineOffsetSeconds : 0;
  const prepared = (Array.isArray(segments) ? segments : [])
    .map((segment) => ({
      text: String(segment?.text ?? "").trim(),
      start: Math.max(0, offset + Number(segment?.start ?? 0)),
      end: Math.max(0, offset + Number(segment?.end ?? segment?.start ?? 0))
    }))
    .filter((segment) => segment.text && Number.isFinite(segment.start) && Number.isFinite(segment.end))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const entries = [];
  let previousEndFrame = 0;
  for (const [index, segment] of prepared.entries()) {
    const chunks = captionTextChunks(segment.text);
    if (!chunks.length) continue;
    const startFrame = Math.max(previousEndFrame, Math.round(segment.start * fps));
    let endFrame = Math.max(startFrame + chunks.length, Math.round(segment.end * fps));
    const nextStartFrame = index + 1 < prepared.length
      ? Math.round(prepared[index + 1].start * fps)
      : null;
    if (nextStartFrame !== null && nextStartFrame > startFrame) {
      endFrame = Math.max(startFrame + chunks.length, Math.min(endFrame, nextStartFrame));
    }
    const totalFrames = Math.max(chunks.length, endFrame - startFrame);
    const weights = chunks.map((chunk) => Math.max(1, chunk.length));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    let cursor = startFrame;
    let consumedWeight = 0;
    for (const [chunkIndex, content] of chunks.entries()) {
      consumedWeight += weights[chunkIndex];
      const boundary = chunkIndex === chunks.length - 1
        ? startFrame + totalFrames
        : Math.max(cursor + 1, startFrame + Math.round((totalFrames * consumedWeight) / totalWeight));
      entries.push({ startFrame: cursor, durationFrames: Math.max(1, boundary - cursor), content });
      cursor = boundary;
    }
    previousEndFrame = cursor;
  }
  return entries;
}

export async function addTranscriptMediaToTimeline(media, startFrame, requestedTrackIndex) {
  const fps = Math.max(1, state.timeline?.fps ?? 30);
  const sourceStart = Math.min(...media.transcriptSegments.map((segment) => Number(segment.start ?? 0)));
  const offset = Math.max(0, startFrame) / fps - (Number.isFinite(sourceStart) ? sourceStart : 0);
  const entries = captionEntriesFromTranscript(media.transcriptSegments, offset, fps);
  if (!entries.length) throw new Error("This subtitle asset contains no usable timed text.");
  const firstFrame = entries[0].startFrame;
  const lastFrame = Math.max(...entries.map((entry) => entry.startFrame + entry.durationFrames));
  const trackIndex = await safeTrackForMedia(
    { type: "text" },
    firstFrame,
    Math.max(1, lastFrame - firstFrame),
    requestedTrackIndex,
    false
  );
  const result = await tool("add_captions", {
    entries,
    ...(Number.isInteger(trackIndex) ? { trackIndex } : {}),
    mediaRef: media.id,
    mediaName: media.name,
    preserveMedia: true,
    fontSize: Math.max(32, Math.round(state.timeline.height / 22)),
    color: "#ffffff",
    alignment: "center",
    transform: { centerX: 0.5, centerY: 0.84, width: 0.84, height: 0.18 }
  });
  const addedIds = result.addedClipIds ?? [];
  state.selectedMedia = media.id;
  state.selectedClip = addedIds[0] ?? null;
  state.selectedClips = new Set(addedIds.slice(0, 1));
  if (addedIds.length) {
    const location = findClipLocation(addedIds[0]);
    if (location) state.activeTrackId = state.timeline.tracks[location.trackIndex]?.id ?? state.activeTrackId;
    setCurrentFrame(firstFrame);
  }
  markNewTimelineClips(addedIds);
  if (addedIds[0]) revealTimelineClip(addedIds[0]);
  return addedIds;
}

async function autoCaptionsFromUi() {
  const selectedClip = state.selectedClip ? findClip(state.selectedClip) : null;
  if (!selectedClip && !state.selectedMedia) {
    setAiProgress("Select a video or audio clip on the timeline first, then press Auto Captions.", "warn");
    return;
  }
  const button = $("auto-captions");
  state.aiBusy = true;
  button.disabled = true;
  const original = button.textContent;
  button.textContent = "Transcribing…";
  state.transcriptionPercent = 0;
  setAiProgress("", "", 8);
  let phase = "transcription";
  try {
    setAiProgress("", "", 12);
    await transcribeSelectedMediaFromUi();
    if (!state.lastTranscript?.segments?.length) {
      setAiProgress("The transcription returned no speech segments. Check the clip has audible speech and retry.", "warn");
      return;
    }
    setAiProgress("", "", 90);
    phase = "captions";
    await addCaptionsFromTranscriptFromUi();
    setAiProgress("", "ok", 100);
    log(`Done: ${state.lastTranscript.segments.length} timed captions added to the text timeline and saved in Media.`);
  } catch (error) {
    setAiProgress(
      phase === "captions"
        ? `The transcription completed, but captions could not be displayed on the timeline: ${error.message}`
        : `Local transcription failed: ${error.message}`,
      "error"
    );
  } finally {
    state.aiBusy = false;
    button.disabled = false;
    button.textContent = original;
    renderSettings();
  }
}

export function initCaptions() {
  $("auto-captions").onclick = () => autoCaptionsFromUi().catch((error) => log(error.message));
}
