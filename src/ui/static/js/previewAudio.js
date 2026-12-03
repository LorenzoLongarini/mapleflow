import { fadeMultiplierUi, sampleNumberKeyframes, sourceSecondsForClip } from "./clipGeometry.js";
import { clipMediaType } from "./clips.js";
import { $, cssEscape } from "./dom.js";
import { playPreviewMedia } from "./preview.js";
import { state } from "./state.js";
import { clamp } from "./util.js";

function audibleTimelineAudioClipsAt(frame) {
  if (!state.timeline) return [];
  const visualByLink = new Map();
  state.timeline.tracks.forEach((track, trackIndex) => {
    if (track.type === "audio") return;
    for (const clip of track.clips) {
      if (clip.linkGroupId && clipMediaType(clip) !== "audio") visualByLink.set(clip.linkGroupId, { clip, track, trackIndex });
    }
  });
  const audible = [];
  state.timeline.tracks.forEach((track, trackIndex) => {
    if (track.type !== "audio" || track.muted) return;
    for (const clip of track.clips) {
      if (clipMediaType(clip) !== "audio" || frame < clip.startFrame || frame >= clip.startFrame + clip.durationFrames) continue;
      const linkedVisual = clip.linkGroupId ? visualByLink.get(clip.linkGroupId) : null;
      if (linkedVisual && (linkedVisual.track?.muted || linkedVisual.track?.hidden)) continue;
      const animatedVolume = sampleNumberKeyframes(
        clip.keyframes?.volume,
        frame - clip.startFrame,
        clip.volume ?? 1
      );
      audible.push({
        clip,
        trackIndex,
        volume: clamp(animatedVolume * fadeMultiplierUi(clip, frame), 0, 2)
      });
    }
  });
  return audible;
}

export function syncPreviewAudio(frame) {
  const preview = $("preview");
  let bus = preview.querySelector(":scope > .preview-audio-bus");
  if (!bus) {
    bus = document.createElement("div");
    bus.className = "preview-audio-bus";
    bus.hidden = true;
    preview.appendChild(bus);
  }
  const audible = audibleTimelineAudioClipsAt(frame);
  const activeIds = new Set(audible.map(({ clip }) => clip.id));
  const upcoming = state.playing
    ? upcomingTimelineAudioClipsAt(frame).filter(({ clip }) => !activeIds.has(clip.id))
    : [];
  const staged = [...audible, ...upcoming];
  const wanted = new Set(staged.map(({ clip }) => clip.id));
  for (const stale of [...bus.querySelectorAll("audio")]) {
    if (wanted.has(stale.dataset.clipId)) continue;
    releasePreviewAudioElement(stale);
    stale.removeAttribute("src");
    stale.remove();
  }
  for (const { clip, volume, preload = false } of staged) {
    let audio = bus.querySelector(`audio[data-clip-id="${cssEscape(clip.id)}"]`);
    if (!audio) {
      audio = document.createElement("audio");
      audio.dataset.clipId = clip.id;
      audio.src = `/api/media/${encodeURIComponent(clip.mediaRef)}/raw`;
      audio.preload = "auto";
      audio.onloadedmetadata = () => syncPreviewAudio(state.currentFrame);
      audio.oncanplay = () => {
        if (state.playing && audio.dataset.preload !== "1" && audio.paused) playPreviewMedia(audio);
      };
      bus.appendChild(audio);
    }
    audio.dataset.preload = preload ? "1" : "0";
    const targetSeconds = sourceSecondsForClip(clip, preload ? clip.startFrame : frame);
    const sync = () => {
      if (audio.readyState >= 1 && (!state.playing || Math.abs(audio.currentTime - targetSeconds) > 0.25)) {
        try { audio.currentTime = targetSeconds; } catch { /* Metadata may not be ready yet. */ }
      }
      audio.playbackRate = Math.max(0.05, clip.speed ?? 1);
      audio.muted = preload;
      setPreviewAudioGain(audio, preload ? 0 : volume);
      if (state.playing && !preload) {
        if (audio.paused) playPreviewMedia(audio);
      } else if (!audio.paused) audio.pause();
    };
    if (audio.readyState >= 1) sync();
  }
}

function upcomingTimelineAudioClipsAt(frame) {
  if (!state.timeline) return [];
  const horizon = Math.max(1, Math.round(state.timeline.fps * 2));
  const visualByLink = new Map();
  state.timeline.tracks.forEach((track) => {
    if (track.type === "audio") return;
    for (const clip of track.clips) {
      if (clip.linkGroupId && clipMediaType(clip) !== "audio") visualByLink.set(clip.linkGroupId, track);
    }
  });
  const candidates = state.timeline.tracks.flatMap((track, trackIndex) => {
    if (track.type !== "audio" || track.muted) return [];
    return track.clips
      .filter((clip) => clipMediaType(clip) === "audio" && clip.startFrame > frame && clip.startFrame <= frame + horizon)
      .filter((clip) => {
        const linkedVisualTrack = clip.linkGroupId ? visualByLink.get(clip.linkGroupId) : null;
        return !linkedVisualTrack || (!linkedVisualTrack.hidden && !linkedVisualTrack.muted);
      })
      .map((clip) => ({ clip, trackIndex, volume: clip.volume ?? 1, preload: true }));
  });
  return candidates
    .sort((a, b) => a.clip.startFrame - b.clip.startFrame || a.trackIndex - b.trackIndex)
    .filter((entry, index, rows) => rows.findIndex((candidate) => candidate.trackIndex === entry.trackIndex) === index)
    .slice(0, 4);
}

export function releasePreviewAudioElement(audio) {
  try { audio.pause(); } catch { /* Ignore stale preview audio. */ }
  try { audio._mapleFlowSourceNode?.disconnect(); } catch { /* Ignore detached Web Audio nodes. */ }
  try { audio._mapleFlowGainNode?.disconnect(); } catch { /* Ignore detached Web Audio nodes. */ }
  delete audio._mapleFlowSourceNode;
  delete audio._mapleFlowGainNode;
}

function setPreviewAudioGain(audio, volume) {
  const gain = clamp(Number(volume) || 0, 0, 2);
  if (audio._mapleFlowGainNode) {
    audio.volume = 1;
    const context = audio._mapleFlowGainNode.context;
    audio._mapleFlowGainNode.gain.setValueAtTime(gain, context.currentTime);
    return;
  }
  const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
  if (!AudioContextClass) {
    audio.volume = Math.min(1, gain);
    return;
  }
  try {
    if (!state.previewAudioContext || state.previewAudioContext.state === "closed") {
      state.previewAudioContext = new AudioContextClass();
    }
    const source = state.previewAudioContext.createMediaElementSource(audio);
    const gainNode = state.previewAudioContext.createGain();
    source.connect(gainNode);
    gainNode.connect(state.previewAudioContext.destination);
    audio._mapleFlowSourceNode = source;
    audio._mapleFlowGainNode = gainNode;
    audio.volume = 1;
    gainNode.gain.setValueAtTime(gain, state.previewAudioContext.currentTime);
    state.previewAudioContext.resume?.().catch(() => {});
  } catch {
    audio.volume = Math.min(1, gain);
  }
}
