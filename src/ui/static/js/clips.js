import { mediaTypeAbbr } from "./mediaLibrary.js";
import { state } from "./state.js";

export function clipDisplayName(clip, type) {
  if (type === "text") return clip.textContent || "Text";
  const media = state.media?.entries.find((item) => item.id === clip.mediaRef);
  return media?.name ?? mediaTypeAbbr(type);
}

export function linkedAudioClipForVisualClip(clip) {
  if (!clip?.linkGroupId) return null;
  return allTimelineClipLocations().find(({ clip: candidate }) =>
    candidate.id !== clip.id
    && candidate.linkGroupId === clip.linkGroupId
    && clipMediaType(candidate) === "audio"
  )?.clip ?? null;
}

export function isLinkedSourceAudioClip(clip) {
  if (clipMediaType(clip) !== "audio" || clip.sourceClipType !== "video" || !clip.linkGroupId) return false;
  return allTimelineClipLocations().some(({ clip: candidate }) =>
    candidate.id !== clip.id
    && candidate.linkGroupId === clip.linkGroupId
    && clipMediaType(candidate) === "video"
  );
}

export function clipMediaType(clip) {
  if (!clip) return null;
  if (clip.mediaType) return clip.mediaType;
  const media = state.media?.entries.find((item) => item.id === clip.mediaRef);
  return media?.type ?? "video";
}

export function expandLinkedClipIds(ids) {
  const expanded = new Set(ids);
  let changed = true;
  while (changed) {
    changed = false;
    const linkGroups = new Set();
    const editGroups = new Set();
    for (const id of expanded) {
      const candidate = findClipLocation(id)?.clip;
      if (candidate?.linkGroupId) linkGroups.add(candidate.linkGroupId);
      if (candidate?.editGroupId) editGroups.add(candidate.editGroupId);
    }
    for (const { clip } of allTimelineClipLocations()) {
      if (
        (clip.linkGroupId && linkGroups.has(clip.linkGroupId))
        || (clip.editGroupId && editGroups.has(clip.editGroupId))
      ) {
        if (!expanded.has(clip.id)) changed = true;
        expanded.add(clip.id);
      }
    }
  }
  return expanded;
}

export function timelineHasClips() {
  return state.timeline?.tracks?.some((track) => (track.clips?.length ?? 0) > 0) ?? false;
}

export function adjacentClip(track, clip, edge) {
  if (!track) return null;
  const boundary = edge === "right" ? clip.startFrame + clip.durationFrames : clip.startFrame;
  const sorted = [...track.clips].sort((a, b) => a.startFrame - b.startFrame);
  return sorted.find((candidate) => {
    if (candidate.id === clip.id) return false;
    return edge === "right"
      ? candidate.startFrame === boundary
      : candidate.startFrame + candidate.durationFrames === boundary;
  }) ?? null;
}

export function touchingClip(trackIndex, clip, direction) {
  const edge = direction === "next" ? "right" : "left";
  return adjacentClip(state.timeline?.tracks?.[trackIndex], clip, edge);
}

export function findClip(id) {
  return findClipLocation(id)?.clip ?? null;
}

export function findClipLocation(id) {
  if (!id || !state.timeline) return null;
  for (const [trackIndex, track] of state.timeline.tracks.entries()) {
    const clipIndex = track.clips.findIndex((candidate) => candidate.id === id);
    if (clipIndex >= 0) return { trackIndex, clipIndex, clip: track.clips[clipIndex] };
  }
  return null;
}

export function allTimelineClipLocations() {
  if (!state.timeline) return [];
  return state.timeline.tracks.flatMap((track, trackIndex) =>
    track.clips.map((clip, clipIndex) => ({ trackIndex, clipIndex, clip }))
  );
}
