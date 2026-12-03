import { ToolError } from "./errors.js";
import {
  clipEndFrame,
  computeOverwrite,
  mergeRanges,
  sampleAnimPairTrack,
  sampleCropTrack,
  sampleNumberTrack,
  type FrameRange,
  type OverwriteAction
} from "./timeline.js";
import { clipsInLinkGroup, findClip, requireTrackIndex, sortTrack } from "./tracks.js";
import type { Clip, Interpolation, KeyframeTrack, Timeline, Track } from "./types.js";

export interface SplitRequest {
  clipId: string;
  atFrame: number;
}

export function clampClip(clip: Clip): void {
  clip.durationFrames = Math.max(1, Math.trunc(clip.durationFrames));
  clip.trimStartFrame = Math.max(0, Math.trunc(clip.trimStartFrame));
  clip.trimEndFrame = Math.max(0, Math.trunc(clip.trimEndFrame));
  clip.fadeInFrames = Math.max(0, Math.min(clip.fadeInFrames, clip.durationFrames));
  clip.fadeOutFrames = Math.max(0, Math.min(clip.fadeOutFrames, clip.durationFrames - clip.fadeInFrames));
}

function splitClipAt(timeline: Timeline, clipId: string, atFrame: number): string {
  const loc = findClip(timeline, clipId);
  if (!loc) throw new ToolError(`Clip not found: ${clipId}`);
  const track = timeline.tracks[loc.trackIndex];
  const clip = track.clips[loc.clipIndex];
  if (atFrame <= clip.startFrame || atFrame >= clipEndFrame(clip)) {
    throw new ToolError(`Split frame ${atFrame} must be strictly inside clip ${clipId}`);
  }
  const right = structuredClone(clip);
  right.id = crypto.randomUUID();
  const leftDuration = atFrame - clip.startFrame;
  const rightDuration = clipEndFrame(clip) - atFrame;
  right.startFrame = atFrame;
  right.durationFrames = rightDuration;
  right.trimStartFrame = clip.trimStartFrame + Math.round(leftDuration * clip.speed);
  splitClipAnimationTracks(clip, right, leftDuration);
  // Fades belong to the outer edges of the original clip. Keeping the
  // original fade-in on the new right half makes its first frame transparent
  // (black on an otherwise empty timeline), while copying fade-out onto the
  // left half creates the same problem immediately before the cut.
  clip.fadeOutFrames = 0;
  right.fadeInFrames = 0;
  clip.durationFrames = leftDuration;
  clampClip(clip);
  clampClip(right);
  track.clips.push(right);
  sortTrack(track);
  return right.id;
}

/**
 * Cuts every requested clip, and any linked partner the frame also falls
 * inside, returning the ids of the new right-hand pieces.
 */
export function splitLinkedClips(timeline: Timeline, requested: SplitRequest[]): string[] {
  const created: string[] = [];
  const rightLinkGroups = new Map<string, string>();
  for (const split of expandLinkedSplits(timeline, requested).sort((a, b) => b.atFrame - a.atFrame)) {
    const loc = findClip(timeline, split.clipId);
    if (!loc) throw new ToolError(`Clip not found: ${split.clipId}`);
    const linkGroupId = timeline.tracks[loc.trackIndex].clips[loc.clipIndex].linkGroupId;
    const rightId = splitClipAt(timeline, split.clipId, split.atFrame);
    if (linkGroupId) {
      const boundaryKey = `${linkGroupId}\u0000${split.atFrame}`;
      let rightLinkGroupId = rightLinkGroups.get(boundaryKey);
      if (!rightLinkGroupId) {
        rightLinkGroupId = crypto.randomUUID();
        rightLinkGroups.set(boundaryKey, rightLinkGroupId);
      }
      const rightLoc = findClip(timeline, rightId)!;
      timeline.tracks[rightLoc.trackIndex].clips[rightLoc.clipIndex].linkGroupId = rightLinkGroupId;
    }
    created.push(rightId);
  }
  return created;
}

/**
 * A linked video/audio pair is one edit unit, but the two temporal halves
 * created by a cut must not remain in the same link group. Otherwise deleting
 * either half later expands to every piece of the original clip.
 */
function expandLinkedSplits(timeline: Timeline, requested: SplitRequest[]): SplitRequest[] {
  const expanded = new Map<string, SplitRequest>();
  for (const split of requested) {
    const loc = findClip(timeline, split.clipId);
    if (!loc) throw new ToolError(`Clip not found: ${split.clipId}`);
    const clip = timeline.tracks[loc.trackIndex].clips[loc.clipIndex];
    const candidates = clip.linkGroupId
      ? clipsInLinkGroup(timeline, clip.linkGroupId).map((entry) => entry.clip)
      : [clip];
    for (const candidate of candidates) {
      if (split.atFrame <= candidate.startFrame || split.atFrame >= clipEndFrame(candidate)) continue;
      expanded.set(`${candidate.id}\u0000${split.atFrame}`, { clipId: candidate.id, atFrame: split.atFrame });
    }
  }
  return [...expanded.values()];
}

function splitClipAnimationTracks(left: Clip, right: Clip, boundaryFrame: number): void {
  [left.opacityTrack, right.opacityTrack] = splitKeyframeTrack(
    left.opacityTrack,
    boundaryFrame,
    left.opacity,
    sampleNumberTrack
  );
  [left.volumeTrack, right.volumeTrack] = splitKeyframeTrack(
    left.volumeTrack,
    boundaryFrame,
    left.volume,
    sampleNumberTrack
  );
  [left.rotationTrack, right.rotationTrack] = splitKeyframeTrack(
    left.rotationTrack,
    boundaryFrame,
    left.transform.rotation,
    sampleNumberTrack
  );
  [left.positionTrack, right.positionTrack] = splitKeyframeTrack(
    left.positionTrack,
    boundaryFrame,
    {
      a: left.transform.centerX - left.transform.width / 2,
      b: left.transform.centerY - left.transform.height / 2
    },
    sampleAnimPairTrack
  );
  [left.scaleTrack, right.scaleTrack] = splitKeyframeTrack(
    left.scaleTrack,
    boundaryFrame,
    { a: left.transform.width, b: left.transform.height },
    sampleAnimPairTrack
  );
  [left.cropTrack, right.cropTrack] = splitKeyframeTrack(
    left.cropTrack,
    boundaryFrame,
    left.crop,
    sampleCropTrack
  );

  for (let effectIndex = 0; effectIndex < (left.effects?.length ?? 0); effectIndex++) {
    const leftEffect = left.effects![effectIndex];
    const rightEffect = right.effects?.[effectIndex];
    if (!rightEffect) continue;
    for (const [paramName, leftParam] of Object.entries(leftEffect.params)) {
      const rightParam = rightEffect.params[paramName];
      if (!rightParam) continue;
      [leftParam.track, rightParam.track] = splitKeyframeTrack(
        leftParam.track,
        boundaryFrame,
        leftParam.value ?? 0,
        sampleNumberTrack
      );
    }
  }
}

function splitKeyframeTrack<T>(
  track: KeyframeTrack<T> | undefined,
  boundaryFrame: number,
  fallback: T,
  sample: (track: KeyframeTrack<T> | undefined, frame: number, fallback: T) => T
): [KeyframeTrack<T> | undefined, KeyframeTrack<T> | undefined] {
  if (!track || track.keyframes.length === 0) return [undefined, undefined];
  const sorted = [...track.keyframes].sort((a, b) => a.frame - b.frame);
  const exact = sorted.find((keyframe) => keyframe.frame === boundaryFrame);
  const previous = [...sorted].reverse().find((keyframe) => keyframe.frame < boundaryFrame);
  const boundary = {
    frame: boundaryFrame,
    value: structuredClone(sample(track, boundaryFrame, fallback)),
    interpolationOut: exact?.interpolationOut ?? previous?.interpolationOut ?? "linear" as Interpolation
  };
  const leftKeyframes = sorted
    .filter((keyframe) => keyframe.frame <= boundaryFrame)
    .map((keyframe) => structuredClone(keyframe));
  if (!exact) leftKeyframes.push(boundary);
  const rightKeyframes = [
    { ...structuredClone(boundary), frame: 0 },
    ...sorted
      .filter((keyframe) => keyframe.frame > boundaryFrame)
      .map((keyframe) => ({ ...structuredClone(keyframe), frame: keyframe.frame - boundaryFrame }))
  ];
  return [{ keyframes: leftKeyframes }, { keyframes: rightKeyframes }];
}

export function clearRegion(track: Track, start: number, end: number): void {
  for (const action of computeOverwrite(track.clips, start, end)) {
    applyOverwrite(track, action);
  }
  sortTrack(track);
}

/**
 * Clears a region of a track for an overwrite and takes the same frames out
 * of whatever is linked to the clips it cuts, so a video never loses a part
 * that its audio keeps playing.
 */
export function clearLinkedRegion(timeline: Timeline, trackIndex: number, start: number, end: number): void {
  const track = requireTrackIndex(timeline, trackIndex);
  const cutGroups = linkGroupsInRanges(track, [{ start, end }]);
  clearRegion(track, start, end);
  for (const other of timeline.tracks) {
    if (other === track) continue;
    const partners = other.clips.filter((clip) => clip.linkGroupId !== undefined && cutGroups.has(clip.linkGroupId));
    if (partners.length === 0) continue;
    for (const action of computeOverwrite(partners, start, end)) applyOverwrite(other, action);
    sortTrack(other);
  }
  regroupLinkedPieces(timeline, cutGroups);
}

function applyOverwrite(track: Track, action: OverwriteAction): void {
  const index = track.clips.findIndex((clip) => clip.id === action.clipId);
  if (index < 0) return;
  const clip = track.clips[index];
  switch (action.type) {
    case "remove":
      track.clips.splice(index, 1);
      break;
    case "trimEnd":
      clip.durationFrames = action.newDuration;
      // A cut edge is not the clip's own ending: see the trimStart case.
      clip.fadeOutFrames = 0;
      clampClip(clip);
      break;
    case "trimStart": {
      // Keyframe frames are clip-relative: rebase them onto the new start or
      // the surviving animation replays the removed head of the clip.
      const discard = structuredClone(clip);
      splitClipAnimationTracks(discard, clip, action.newStartFrame - clip.startFrame);
      clip.startFrame = action.newStartFrame;
      clip.trimStartFrame = action.newTrimStart;
      clip.durationFrames = action.newDuration;
      // The new left edge sits mid-content against overwritten material; a
      // surviving fade-in would render it transparent (black) in exports.
      clip.fadeInFrames = 0;
      clampClip(clip);
      break;
    }
    case "split": {
      const right = structuredClone(clip);
      right.id = action.rightId;
      right.startFrame = action.rightStartFrame;
      right.trimStartFrame = action.rightTrimStart;
      right.durationFrames = action.rightDuration;
      splitClipAnimationTracks(clip, right, action.rightStartFrame - clip.startFrame);
      // Same rationale as splitClipAt: fades belong to the outer edges of the
      // original clip, not to the freshly cut inner edges.
      clip.fadeOutFrames = 0;
      right.fadeInFrames = 0;
      clip.durationFrames = action.leftDuration;
      clampClip(clip);
      clampClip(right);
      track.clips.push(right);
      break;
    }
  }
}

export interface RippleDeleteOptions {
  /**
   * What happens on tracks that hold nothing linked to the cut. "follow" (the
   * default) keeps sync-locked tracks in step with it; "keep" leaves them alone.
   */
  otherTracks?: "follow" | "keep";
}

export interface RippleDeleteResult {
  removedFrames: number;
  /** Clips on following tracks that lay entirely inside a removed range. */
  removedClipIds: string[];
  /** Indexes of the tracks whose clips moved to follow the cut. */
  followedTrackIndexes: number[];
}

/**
 * Ripple-deletes ranges from a track and from every track that holds a clip
 * linked to one being cut, so a video and its audio lose the same frames and
 * stay in sync. Each surviving piece then gets its own link group: the pieces
 * of one original clip are separate clips, and deleting one must not take the
 * others with it.
 *
 * Every other sync-locked track follows the cut without being cut itself: see
 * followRippleOnTrack.
 */
export function rippleDeleteLinkedRanges(
  timeline: Timeline,
  trackIndex: number,
  ranges: FrameRange[],
  options: RippleDeleteOptions = {}
): RippleDeleteResult {
  const track = requireTrackIndex(timeline, trackIndex);
  const merged = mergeRanges(ranges);
  const cutGroups = linkGroupsInRanges(track, merged);
  const partnerTracks = timeline.tracks
    .map((_, index) => index)
    .filter((index) =>
      index !== trackIndex
      && timeline.tracks[index].clips.some((clip) => clip.linkGroupId !== undefined && cutGroups.has(clip.linkGroupId))
    );

  const removedFrames = rippleDeleteTrackRanges(timeline, trackIndex, merged);
  for (const index of partnerTracks) rippleDeleteTrackRanges(timeline, index, merged);
  regroupLinkedPieces(timeline, cutGroups);

  const removedClipIds: string[] = [];
  const followedTrackIndexes: number[] = [];
  if (options.otherTracks !== "keep") {
    for (const [index, other] of timeline.tracks.entries()) {
      if (index === trackIndex || partnerTracks.includes(index) || !other.syncLocked) continue;
      const followed = followRippleOnTrack(other, merged);
      removedClipIds.push(...followed.removedClipIds);
      if (followed.moved || followed.removedClipIds.length > 0) followedTrackIndexes.push(index);
    }
  }
  return { removedFrames, removedClipIds, followedTrackIndexes };
}

/** Link groups of the clips on a track that any of the ranges touches. */
function linkGroupsInRanges(track: Track, ranges: FrameRange[]): Set<string> {
  return new Set(
    track.clips
      .filter((clip) => ranges.some((range) => clip.startFrame < range.end && clipEndFrame(clip) > range.start))
      .map((clip) => clip.linkGroupId)
      .filter((groupId): groupId is string => Boolean(groupId))
  );
}

/**
 * After a cut, the pieces of one linked video/audio pair still share the
 * original link group. Pieces that start together stay paired; each pair gets
 * a group of its own, and the earliest keeps the original.
 */
function regroupLinkedPieces(timeline: Timeline, groupIds: Iterable<string>): void {
  for (const groupId of groupIds) {
    const pieces = clipsInLinkGroup(timeline, groupId)
      .map((entry) => entry.clip)
      .sort((left, right) => left.startFrame - right.startFrame);
    const groupByStart = new Map<number, string>();
    for (const piece of pieces) {
      if (!groupByStart.has(piece.startFrame)) {
        groupByStart.set(piece.startFrame, groupByStart.size === 0 ? groupId : crypto.randomUUID());
      }
      piece.linkGroupId = groupByStart.get(piece.startFrame);
    }
  }
}

function rippleDeleteTrackRanges(timeline: Timeline, trackIndex: number, ranges: FrameRange[]): number {
  const track = requireTrackIndex(timeline, trackIndex);
  const merged = mergeRanges(ranges);
  let removedFrames = 0;
  for (const range of [...merged].sort((a, b) => b.start - a.start)) {
    removedFrames += range.end - range.start;
    for (const clip of [...track.clips]) {
      const start = clip.startFrame;
      const end = clipEndFrame(clip);
      if (end <= range.start || start >= range.end) continue;
      if (start >= range.start && end <= range.end) {
        track.clips = track.clips.filter((candidate) => candidate.id !== clip.id);
      } else if (start < range.start && end > range.end) {
        splitClipAt(timeline, clip.id, range.end);
        const loc = findClip(timeline, clip.id)!;
        timeline.tracks[loc.trackIndex].clips[loc.clipIndex].durationFrames = range.start - start;
      } else if (start < range.start) {
        clip.durationFrames = range.start - start;
        // As with a split, a fade belongs to the clip's own edge, not to a cut.
        clip.fadeOutFrames = 0;
        clampClip(clip);
      } else {
        const trim = range.end - start;
        // Same rebase as an overwrite that trims a clip's head: keyframes
        // are clip-relative and would otherwise replay the removed part.
        splitClipAnimationTracks(structuredClone(clip), clip, trim);
        clip.startFrame = range.end;
        clip.trimStartFrame += Math.round(trim * clip.speed);
        clip.durationFrames = end - range.end;
        clip.fadeInFrames = 0;
        clampClip(clip);
      }
    }
    for (const clip of track.clips) {
      if (clip.startFrame >= range.end) clip.startFrame -= range.end - range.start;
    }
  }
  sortTrack(track);
  return removedFrames;
}

/**
 * Keeps a track in step with a ripple delete made elsewhere, without cutting
 * it: titles, overlays and sound effects stay on the moment they belong to.
 * A clip that lay entirely inside a removed range goes with it. Every other
 * clip keeps its length and moves earlier by the frames removed before it, but
 * never into the clip before it - so a music bed that spans the cut stays put
 * and whatever follows it stays behind it.
 */
function followRippleOnTrack(track: Track, ranges: FrameRange[]): { removedClipIds: string[]; moved: boolean } {
  const removedBefore = (frame: number) =>
    ranges.reduce((total, range) => total + Math.max(0, Math.min(frame, range.end) - range.start), 0);
  const removedClipIds: string[] = [];
  const kept: Clip[] = [];
  let previousEnd = 0;
  let moved = false;
  for (const clip of [...track.clips].sort((left, right) => left.startFrame - right.startFrame)) {
    if (ranges.some((range) => clip.startFrame >= range.start && clipEndFrame(clip) <= range.end)) {
      removedClipIds.push(clip.id);
      continue;
    }
    const startFrame = Math.max(previousEnd, clip.startFrame - removedBefore(clip.startFrame));
    if (startFrame !== clip.startFrame) moved = true;
    clip.startFrame = startFrame;
    previousEnd = clipEndFrame(clip);
    kept.push(clip);
  }
  track.clips = kept;
  return { removedClipIds, moved };
}

/**
 * Maps a range of source seconds to the timeline frames on which the clip
 * shows it, or undefined when the clip shows none of it: after a cut each
 * piece only covers part of the source, and a range that belongs to another
 * piece must leave this one alone.
 */
export function sourceSecondsRangeToFrames(clip: Clip, range: FrameRange, fps: number): FrameRange | undefined {
  const toTimelineFrame = (seconds: number) =>
    Math.round(clip.startFrame + (seconds * fps - clip.trimStartFrame) / Math.max(clip.speed, 0.0001));
  const start = Math.max(clip.startFrame, toTimelineFrame(range.start));
  const end = Math.min(clipEndFrame(clip), toTimelineFrame(range.end));
  return end > start ? { start, end } : undefined;
}
