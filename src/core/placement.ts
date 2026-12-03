import { defaults } from "./constants.js";
import { requireTrackIndex, sortTrack, trackRangeIsFree } from "./tracks.js";
import { createClip, createTrack, type ClipType, type MediaManifestEntry, type Timeline, type Transform } from "./types.js";

export function placeAssetClip(
  timeline: Timeline,
  trackIndex: number,
  asset: MediaManifestEntry,
  options: {
    startFrame: number;
    durationFrames: number;
    trimStartFrame: number;
    trimEndFrame: number;
    includeLinkedAudio?: boolean;
    transform?: Transform;
    generatedRole?: string;
    sourceClipId?: string;
  }
): string[] {
  const track = requireTrackIndex(timeline, trackIndex);
  const clip = createClip({
    mediaRef: asset.id,
    mediaType: asset.type,
    sourceClipType: asset.type,
    startFrame: options.startFrame,
    durationFrames: options.durationFrames,
    trimStartFrame: options.trimStartFrame,
    trimEndFrame: options.trimEndFrame,
    transform: options.transform,
    generatedRole: options.generatedRole,
    sourceClipId: options.sourceClipId
  });
  track.clips.push(clip);
  sortTrack(track);
  const ids = [clip.id];

  if (asset.type === "video" && asset.hasAudio && options.includeLinkedAudio !== false) {
    let audioTrackIndex = timeline.tracks.findIndex((candidate) =>
      candidate.type === "audio" && trackRangeIsFree(candidate, options.startFrame, options.durationFrames)
    );
    if (audioTrackIndex < 0) {
      timeline.tracks.push(createTrack({ type: "audio" }));
      audioTrackIndex = timeline.tracks.length - 1;
    }
    const linkGroupId = crypto.randomUUID();
    clip.linkGroupId = linkGroupId;
    const audioClip = createClip({
      mediaRef: asset.id,
      mediaType: "audio",
      sourceClipType: "video",
      startFrame: options.startFrame,
      durationFrames: options.durationFrames,
      trimStartFrame: options.trimStartFrame,
      trimEndFrame: options.trimEndFrame,
      linkGroupId
    });
    timeline.tracks[audioTrackIndex].clips.push(audioClip);
    sortTrack(timeline.tracks[audioTrackIndex]);
    ids.push(audioClip.id);
  }

  return ids;
}

export function assetDurationFrames(asset: MediaManifestEntry, fps: number): number {
  return Math.max(1, Math.round(defaultDuration(asset.type, asset.duration) * fps));
}

export function defaultDuration(type: ClipType, duration?: number): number {
  if (duration && duration > 0) return duration;
  if (type === "image") return defaults.imageDurationSeconds;
  if (type === "audio") return defaults.audioTTSDurationSeconds;
  return defaults.textDurationSeconds;
}
