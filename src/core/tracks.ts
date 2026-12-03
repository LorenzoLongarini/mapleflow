import { ToolError } from "./errors.js";
import { clipEndFrame } from "./timeline.js";
import type { Clip, ClipType, Timeline, Track } from "./types.js";

export interface ClipLocation {
  trackIndex: number;
  clipIndex: number;
}

export function allClips(timeline: Timeline): Array<ClipLocation & { clip: Clip }> {
  return timeline.tracks.flatMap((track, trackIndex) => track.clips.map((clip, clipIndex) => ({ trackIndex, clipIndex, clip })));
}

export function findClip(timeline: Timeline, clipId: string): ClipLocation | undefined {
  for (const [trackIndex, track] of timeline.tracks.entries()) {
    const clipIndex = track.clips.findIndex((clip) => clip.id === clipId);
    if (clipIndex >= 0) return { trackIndex, clipIndex };
  }
  return undefined;
}

export function clipsInLinkGroup(timeline: Timeline, linkGroupId: string): Array<ClipLocation & { clip: Clip }> {
  return allClips(timeline).filter((entry) => entry.clip.linkGroupId === linkGroupId);
}

export function expandLinkedClipIds(timeline: Timeline, ids: Set<string>): Set<string> {
  const expanded = new Set(ids);
  let changed = true;
  while (changed) {
    changed = false;
    const linkGroups = new Set<string>();
    const editGroups = new Set<string>();
    for (const { clip } of allClips(timeline)) {
      if (!expanded.has(clip.id)) continue;
      if (clip.linkGroupId) linkGroups.add(clip.linkGroupId);
      if (clip.editGroupId) editGroups.add(clip.editGroupId);
    }
    for (const { clip } of allClips(timeline)) {
      if (
        (clip.linkGroupId && linkGroups.has(clip.linkGroupId))
        || (clip.editGroupId && editGroups.has(clip.editGroupId))
        || (clip.sourceClipId && expanded.has(clip.sourceClipId))
      ) {
        if (!expanded.has(clip.id)) changed = true;
        expanded.add(clip.id);
      }
    }
  }
  return expanded;
}

/**
 * Return the timeline audio that belongs to the supplied selection. Selecting
 * a visual clip includes its linked source audio; selecting one member of an
 * edit group includes every audio member of that edit group. Transcription and
 * audio cleanup share this selection rule.
 */
export function resolveSelectedAudioClipIds(timeline: Timeline, requestedClipIds: readonly string[]): string[] {
  const requested = new Set(requestedClipIds);
  const all = timeline.tracks.flatMap((track) => track.clips);
  const selected = all.filter((clip) => requested.has(clip.id));
  const editGroups = new Set(selected.map((clip) => clip.editGroupId).filter((id): id is string => Boolean(id)));
  const linkGroups = new Set(selected.map((clip) => clip.linkGroupId).filter((id): id is string => Boolean(id)));

  return all
    .filter((clip) => clip.mediaType === "audio" && (
      requested.has(clip.id)
      || Boolean(clip.editGroupId && editGroups.has(clip.editGroupId))
      || Boolean(clip.linkGroupId && linkGroups.has(clip.linkGroupId))
    ))
    .map((clip) => clip.id);
}

export function isCompatible(clipType: ClipType, trackType: ClipType): boolean {
  return clipType === trackType || (isVisual(clipType) && isVisual(trackType));
}

function isVisual(type: ClipType): boolean {
  return type === "video" || type === "image" || type === "text" || type === "lottie";
}

export function hasCompatibleTrack(timeline: Timeline, clipType: ClipType): boolean {
  return timeline.tracks.some((track) => isCompatible(clipType, track.type));
}

export function firstCompatibleTrackIndex(timeline: Timeline, clipType: ClipType): number {
  const index = timeline.tracks.findIndex((track) => isCompatible(clipType, track.type));
  if (index < 0) throw new ToolError(`No compatible track for ${clipType}`);
  return index;
}

export function requireTrackIndex(timeline: Timeline, index: number): Track {
  if (!Number.isInteger(index) || index < 0 || index >= timeline.tracks.length) {
    // "(0..0)" on an empty timeline reads as if index 0 were valid, which sent
    // MCP clients into a retry loop on the first call against a new project.
    throw new ToolError(
      timeline.tracks.length === 0
        ? `track index ${index} out of range: the timeline has no tracks yet`
        : `track index ${index} out of range (0..${timeline.tracks.length - 1})`
    );
  }
  return timeline.tracks[index];
}

export function requireCompatibleTrack(timeline: Timeline, index: number, clipType: ClipType, pathLabel: string): void {
  const track = requireTrackIndex(timeline, index);
  if (!isCompatible(clipType, track.type)) {
    throw new ToolError(`${pathLabel}: ${clipType} is not compatible with ${track.type} track at index ${index}`);
  }
}

export function trackRangeIsFree(track: Track, startFrame: number, durationFrames: number): boolean {
  const endFrame = startFrame + durationFrames;
  return track.clips.every((clip) => clipEndFrame(clip) <= startFrame || clip.startFrame >= endFrame);
}

export function requireFreeTrackRange(track: Track, startFrame: number, durationFrames: number, label: string): void {
  if (!trackRangeIsFree(track, startFrame, durationFrames)) {
    throw new ToolError(`${label} overlaps an existing clip. Choose an empty layer or set overwrite=true explicitly.`);
  }
}

export function sortTrack(track: Track): void {
  track.clips.sort((a, b) => a.startFrame - b.startFrame);
}
