import { tool } from "./api.js";
import {
  allTimelineClipLocations,
  clipMediaType,
  expandLinkedClipIds,
  findClipLocation,
  isLinkedSourceAudioClip,
  linkedAudioClipForVisualClip
} from "./clips.js";
import { $ } from "./dom.js";
import { log } from "./log.js";
import { setCurrentFrame } from "./playback.js";
import { actionTargetClipIds, selectedClipIds } from "./selection.js";
import { state } from "./state.js";
import { activeTrackIndex } from "./tracks.js";
import { magnetizeTracks } from "./trim.js";
import { hexFromRgba, rgbaUi } from "./util.js";

export function copySelectedClips() {
  const entries = actionTargetClipIds()
    .map((id) => findClipLocation(id))
    .filter(Boolean)
    .filter(({ clip }) => !isLinkedSourceAudioClip(clip))
    .map(({ trackIndex, clip }) => ({
      type: clipMediaType(clip),
      trackIndex,
      startFrame: clip.startFrame,
      durationFrames: clip.durationFrames,
      mediaRef: clip.mediaRef,
      trimStartFrame: clip.trimStartFrame ?? 0,
      trimEndFrame: clip.trimEndFrame ?? 0,
      speed: clip.speed ?? 1,
      volume: clip.volume ?? 1,
      opacity: clip.opacity ?? 1,
      fadeInFrames: clip.fadeInFrames ?? 0,
      fadeOutFrames: clip.fadeOutFrames ?? 0,
      includeLinkedAudio: Boolean(linkedAudioClipForVisualClip(clip)),
      transform: clip.transform ? { ...clip.transform } : undefined,
      crop: clip.crop ? { ...clip.crop } : undefined,
      textContent: clip.textContent,
      textStyle: clip.textStyle ? JSON.parse(JSON.stringify(clip.textStyle)) : undefined
    }));
  if (entries.length === 0) return log("Select a clip to copy first.");
  state.clipboard = entries;
  log(`Copied ${entries.length} clip(s). Ctrl+V pastes at the playhead.`);
}

export async function pasteClipsAt(frame) {
  if (!state.clipboard.length) return log("Clipboard is empty. Copy a clip first with Ctrl+C.");
  const base = Math.min(...state.clipboard.map((entry) => entry.startFrame));
  const pastedIds = [];
  for (const entry of state.clipboard) {
    const startFrame = Math.max(0, frame + (entry.startFrame - base));
    let addedIds = [];
    if (entry.type === "text") {
      const style = entry.textStyle ?? {};
      const result = await tool("add_texts", {
        entries: [{
          startFrame,
          durationFrames: entry.durationFrames,
          content: entry.textContent ?? "Text",
          ...(style.fontName ? { fontName: style.fontName } : {}),
          ...(style.fontSize ? { fontSize: Number(style.fontSize) } : {}),
          ...(style.color ? { color: hexFromRgba(rgbaUi(style.color, { r: 1, g: 1, b: 1, a: 1 })) } : {}),
          ...(style.alignment ? { alignment: style.alignment } : {}),
          ...(entry.transform ? { transform: entry.transform } : {}),
          trackIndex: entry.trackIndex
        }]
      });
      addedIds = result.addedClipIds ?? [];
    } else {
      const result = await tool("add_clips", {
        entries: [{
          mediaRef: entry.mediaRef,
          trackIndex: entry.trackIndex,
          startFrame,
          durationFrames: entry.durationFrames,
          trimStartFrame: entry.trimStartFrame,
          trimEndFrame: entry.trimEndFrame,
          includeLinkedAudio: Boolean(entry.includeLinkedAudio),
          ...(entry.transform ? { transform: entry.transform } : {})
        }]
      });
      addedIds = result.addedClipIds ?? [];
    }
    const extras = {
      ...(entry.speed !== 1 ? { speed: entry.speed } : {}),
      ...(entry.volume !== 1 ? { volume: entry.volume } : {}),
      ...(entry.opacity !== 1 ? { opacity: entry.opacity } : {}),
      ...(entry.fadeInFrames > 0 ? { fadeInFrames: entry.fadeInFrames } : {}),
      ...(entry.fadeOutFrames > 0 ? { fadeOutFrames: entry.fadeOutFrames } : {}),
      ...(entry.crop ? { crop: entry.crop } : {})
    };
    if (addedIds.length && Object.keys(extras).length) {
      await tool("set_clip_properties", { clipIds: addedIds, ...extras });
    }
    pastedIds.push(...addedIds);
  }
  if (pastedIds.length) {
    state.selectedClips = new Set(pastedIds);
    state.selectedClip = pastedIds[0];
    setCurrentFrame(frame);
  }
}

export async function duplicateSelectedClips() {
  const ids = actionTargetClipIds().map((id) => findClipLocation(id)).filter(Boolean);
  if (!ids.length) return log("Select a clip to duplicate first.");
  const end = Math.max(...ids.map(({ clip }) => clip.startFrame + clip.durationFrames));
  copySelectedClips();
  await pasteClipsAt(end);
}

export async function cutAtPlayheadFromUi() {
  const frame = state.currentFrame;
  const selectedIds = new Set(actionTargetClipIds());
  let candidateIds;
  if (selectedIds.size > 0) {
    candidateIds = expandLinkedClipIds(selectedIds);
  } else {
    const activeIndex = activeTrackIndex();
    const locations = Number.isInteger(activeIndex)
      ? allTimelineClipLocations().filter(({ trackIndex }) => trackIndex === activeIndex)
      : allTimelineClipLocations();
    candidateIds = new Set(locations
      .filter(({ clip }) => frame > clip.startFrame && frame < clip.startFrame + clip.durationFrames)
      .map(({ clip }) => clip.id));
  }

  const splits = [...candidateIds]
    .map((clipId) => findClipLocation(clipId)?.clip)
    .filter((clip) => clip && frame > clip.startFrame && frame < clip.startFrame + clip.durationFrames)
    .map((clip) => ({ clipId: clip.id, atFrame: frame }));

  if (splits.length === 0) return log("Move the playhead inside a clip to cut.");
  await tool("split_clips", { splits });
  state.selectedClips = new Set(splits.map((split) => split.clipId));
  state.selectedClip = splits[0]?.clipId ?? null;
}

export async function removeClipsFromUi(ids) {
  const clipIds = [...new Set(ids)].filter(Boolean);
  if (clipIds.length === 0) return log("Select a clip first.");
  const trackIndexes = clipIds
    .map((id) => findClipLocation(id)?.trackIndex)
    .filter((trackIndex) => Number.isInteger(trackIndex));
  await tool("remove_clips", { clipIds });
  await magnetizeTracks(trackIndexes);
  state.selectedClip = null;
  state.selectedClips = new Set();
}

export function initClipActions() {
  $("cut-selected").onclick = () => cutAtPlayheadFromUi().catch((error) => log(error.message));

  $("remove-clip").onclick = async () => {
    await removeClipsFromUi(selectedClipIds());
  };
}
