import { clearLinkedRegion, rippleDeleteLinkedRanges, sourceSecondsRangeToFrames, splitLinkedClips, type SplitRequest } from "../../core/clipEdits.js";
import { ToolError } from "../../core/errors.js";
import { assetDurationFrames, placeAssetClip } from "../../core/placement.js";
import { clipEndFrame, computeRipplePush, timelineTotalFrames } from "../../core/timeline.js";
import {
  allClips,
  clipsInLinkGroup,
  expandLinkedClipIds,
  findClip,
  firstCompatibleTrackIndex,
  hasCompatibleTrack,
  isCompatible,
  requireCompatibleTrack,
  requireFreeTrackRange,
  requireTrackIndex,
  sortTrack,
  trackRangeIsFree
} from "../../core/tracks.js";
import { createTrack, createTransform, type ClipType, type Timeline } from "../../core/types.js";
import {
  arrayValue,
  assertNonNegative,
  assertPositive,
  frameRanges,
  intValue,
  numberArray,
  objectArray,
  optionalInt,
  optionalString,
  stringArray,
  stringValue
} from "./args.js";
import { applyClipProperties, setClipKeyframes, transformFromArgs } from "./clipProperties.js";
import type { SessionContext } from "./context.js";

export async function addClips(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const entries = objectArray(args.entries, "entries");
  if (entries.length === 0) throw new ToolError("Missing or empty 'entries' array");
  const hasTrack = entries.map((entry) => entry.trackIndex !== undefined);
  if (hasTrack.some(Boolean) && !hasTrack.every(Boolean)) {
    throw new ToolError("Mixed trackIndex: set it on every entry or omit it on every entry.");
  }

  return ctx.edit("Add Clips", () => {
    const timeline = structuredClone(ctx.timeline);
    // A new project has no tracks at all, so the lane an entry needs has to be
    // created here whether or not the caller named an index: an explicit
    // trackIndex 0 on an empty timeline means "the first lane", not "a lane
    // that must already exist".  With a compatible lane present this is a
    // no-op and the caller's index is honoured unchanged.
    const needsAudio = entries.some((entry) => ctx.asset(stringValue(entry.mediaRef, "mediaRef")).type === "audio");
    const needsVisual = entries.some((entry) => ctx.asset(stringValue(entry.mediaRef, "mediaRef")).type !== "audio");
    if (needsVisual && !hasCompatibleTrack(timeline, "video")) {
      timeline.tracks.unshift(createTrack({ type: "video" }));
    }
    if (needsAudio && !hasCompatibleTrack(timeline, "audio")) {
      timeline.tracks.unshift(createTrack({ type: "audio" }));
    }

    const added: string[] = [];
    for (const [index, entry] of entries.entries()) {
      const asset = ctx.asset(stringValue(entry.mediaRef, `entries[${index}].mediaRef`));
      const startFrame = intValue(entry.startFrame, `entries[${index}].startFrame`);
      const durationFrames = intValue(entry.durationFrames, `entries[${index}].durationFrames`);
      const trimStartFrame = optionalInt(entry.trimStartFrame, `entries[${index}].trimStartFrame`) ?? 0;
      const trimEndFrame = optionalInt(entry.trimEndFrame, `entries[${index}].trimEndFrame`) ?? 0;
      assertNonNegative(startFrame, `entries[${index}].startFrame`);
      assertPositive(durationFrames, `entries[${index}].durationFrames`);
      assertNonNegative(trimStartFrame, `entries[${index}].trimStartFrame`);
      assertNonNegative(trimEndFrame, `entries[${index}].trimEndFrame`);

      const trackIndex = entry.trackIndex === undefined
        ? entry.overwrite === true
          ? firstCompatibleTrackIndex(timeline, asset.type)
          : trackWithRoom(timeline, asset.type, startFrame, durationFrames)
        : intValue(entry.trackIndex, `entries[${index}].trackIndex`);
      requireCompatibleTrack(timeline, trackIndex, asset.type, `entries[${index}].trackIndex`);

      const includeLinkedAudio = entry.includeLinkedAudio === undefined
        ? entry.linkedAudio !== false
        : Boolean(entry.includeLinkedAudio);
      const transform = entry.transform === undefined
        ? undefined
        : transformFromArgs(entry.transform, createTransform());
      const generatedRole = optionalString(entry.generatedRole, `entries[${index}].generatedRole`);
      const sourceClipId = optionalString(entry.sourceClipId, `entries[${index}].sourceClipId`);
      // Importing into the editor must never silently cut an existing clip.
      // Explicit overwrite remains available to automation that requests it.
      if (entry.overwrite === true) {
        clearLinkedRegion(timeline, trackIndex, startFrame, startFrame + durationFrames);
      } else {
        requireFreeTrackRange(timeline.tracks[trackIndex], startFrame, durationFrames, `entries[${index}]`);
      }
      const placed = placeAssetClip(timeline, trackIndex, asset, {
        startFrame,
        durationFrames,
        trimStartFrame,
        trimEndFrame,
        includeLinkedAudio,
        transform,
        generatedRole,
        sourceClipId
      });
      added.push(...placed);
    }

    // Lanes can also appear while placing: one for a clip that found no room,
    // one for the sound of a video. All of them renumber the tracks.
    const before = new Set(ctx.timeline.tracks.map((track) => track.id));
    const created = timeline.tracks.filter((track) => !before.has(track.id)).map((track) => track.id);
    ctx.replaceTimeline(timeline);
    return { addedClipIds: added, createdTrackIds: created, totalFrames: timelineTotalFrames(timeline) };
  });
}

/**
 * The track a clip goes on when the caller names none: the first of its own
 * kind with the range free, then any compatible one, and failing that a new
 * track. Music under a voice and a cutaway over footage both need a second
 * lane, and a caller that only says "put this here" should get one.
 * New audio lanes go below the others, new picture lanes on top.
 */
function trackWithRoom(timeline: Timeline, clipType: ClipType, startFrame: number, durationFrames: number): number {
  const free = (wanted: (trackType: ClipType) => boolean) =>
    timeline.tracks.findIndex((track) => wanted(track.type) && trackRangeIsFree(track, startFrame, durationFrames));
  const sameKind = free((trackType) => trackType === clipType);
  if (sameKind >= 0) return sameKind;
  const compatible = free((trackType) => isCompatible(clipType, trackType));
  if (compatible >= 0) return compatible;
  if (clipType === "audio") {
    timeline.tracks.push(createTrack({ type: "audio" }));
    return timeline.tracks.length - 1;
  }
  timeline.tracks.unshift(createTrack({ type: "video" }));
  return 0;
}

export async function insertClips(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const trackIndex = intValue(args.trackIndex, "trackIndex");
  const atFrame = intValue(args.atFrame, "atFrame");
  const entries = objectArray(args.entries, "entries");
  if (entries.length === 0) throw new ToolError("Missing or empty 'entries' array");
  assertNonNegative(atFrame, "atFrame");

  return ctx.edit("Insert Clips", () => {
    const timeline = structuredClone(ctx.timeline);
    const targetTrack = requireTrackIndex(timeline, trackIndex);
    // Only clips starting at or after atFrame are pushed. A clip that spans
    // atFrame stays where it is, so the inserted clip would land on top of it.
    const spanning = targetTrack.clips.find((clip) => clip.startFrame < atFrame && clipEndFrame(clip) > atFrame);
    if (spanning) {
      throw new ToolError(
        `atFrame ${atFrame} is inside clip ${spanning.id} (${spanning.startFrame}..${clipEndFrame(spanning)}). ` +
        "Insert at a clip boundary, or split the clip at that frame first."
      );
    }
    const specs = entries.map((entry, index) => {
      const asset = ctx.asset(stringValue(entry.mediaRef, `entries[${index}].mediaRef`));
      if (!isCompatible(asset.type, targetTrack.type)) {
        throw new ToolError(`entries[${index}]: asset type ${asset.type} is not compatible with ${targetTrack.type} track`);
      }
      const trimStartFrame = optionalInt(entry.trimStartFrame, `entries[${index}].trimStartFrame`) ?? 0;
      const trimEndFrame = optionalInt(entry.trimEndFrame, `entries[${index}].trimEndFrame`) ?? 0;
      const durationFrames = optionalInt(entry.durationFrames, `entries[${index}].durationFrames`)
        ?? assetDurationFrames(asset, timeline.fps);
      assertPositive(durationFrames, `entries[${index}].durationFrames`);
      return { asset, trimStartFrame, trimEndFrame, durationFrames };
    });

    const pushAmount = specs.reduce((sum, spec) => sum + spec.durationFrames, 0);
    for (const track of timeline.tracks) {
      if (track.id === targetTrack.id || track.syncLocked) {
        for (const shift of computeRipplePush(track.clips, atFrame, pushAmount)) {
          const clip = track.clips.find((candidate) => candidate.id === shift.clipId);
          if (clip) clip.startFrame = shift.newStartFrame;
        }
      }
    }

    const targetIndex = timeline.tracks.findIndex((track) => track.id === targetTrack.id);
    let cursor = atFrame;
    const added: string[] = [];
    for (const spec of specs) {
      added.push(
        ...placeAssetClip(timeline, targetIndex, spec.asset, {
          startFrame: cursor,
          durationFrames: spec.durationFrames,
          trimStartFrame: spec.trimStartFrame,
          trimEndFrame: spec.trimEndFrame
        })
      );
      cursor += spec.durationFrames;
    }

    ctx.replaceTimeline(timeline);
    return { addedClipIds: added, pushedFrames: pushAmount, totalFrames: timelineTotalFrames(timeline) };
  });
}

export async function removeClips(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipIds = stringArray(args.clipIds, "clipIds");
  if (clipIds.length === 0) throw new ToolError("Missing or empty 'clipIds' array");
  return ctx.edit("Remove Clips", () => {
    const timeline = structuredClone(ctx.timeline);
    const expanded = expandLinkedClipIds(timeline, new Set(clipIds));
    for (const track of timeline.tracks) {
      track.clips = track.clips.filter((clip) => !expanded.has(clip.id));
    }
    ctx.replaceTimeline(timeline);
    return { removedClipIds: [...expanded] };
  });
}

export async function moveClips(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const moves = objectArray(args.moves, "moves");
  if (moves.length === 0) throw new ToolError("Missing or empty 'moves' array");
  return ctx.edit("Move Clips", () => {
    const timeline = structuredClone(ctx.timeline);
    const original = new Map(
      allClips(timeline).map((entry) => [entry.clip.id, {
        clip: entry.clip,
        trackIndex: entry.trackIndex,
        startFrame: entry.clip.startFrame
      }])
    );
    const desired = new Map<string, { clipId: string; trackIndex: number; startFrame: number; explicit: boolean }>();
    const applied: Array<{ clipId: string; trackIndex: number; startFrame: number }> = [];
    for (const [index, move] of moves.entries()) {
      const clipId = stringValue(move.clipId, `moves[${index}].clipId`);
      const source = original.get(clipId);
      if (!source) throw new ToolError(`Clip not found: ${clipId}`);
      const toTrack = optionalInt(move.toTrack, `moves[${index}].toTrack`) ?? source.trackIndex;
      const toFrame = optionalInt(move.toFrame, `moves[${index}].toFrame`) ?? source.startFrame;
      assertNonNegative(toFrame, `moves[${index}].toFrame`);
      if (desired.has(clipId)) throw new ToolError(`Duplicate move for clip ${clipId}`);
      desired.set(clipId, { clipId, trackIndex: toTrack, startFrame: toFrame, explicit: true });
    }

    // A single referenced clip still carries its linked audio and its edit
    // group. Explicit multi-selection moves win over inferred destinations.
    const queue = [...desired.values()];
    for (let index = 0; index < queue.length; index += 1) {
      const target = queue[index];
      const source = original.get(target.clipId)!;
      const frameDelta = target.startFrame - source.startFrame;
      const trackDelta = target.trackIndex - source.trackIndex;
      const partners = allClips(timeline).filter(({ clip }) =>
        clip.id !== source.clip.id
        && (
          (source.clip.linkGroupId && clip.linkGroupId === source.clip.linkGroupId)
          || (source.clip.editGroupId && clip.editGroupId === source.clip.editGroupId)
          || clip.sourceClipId === source.clip.id
        )
      );
      for (const partner of partners) {
        if (desired.has(partner.clip.id)) continue;
        const sameEditGroup = Boolean(source.clip.editGroupId && partner.clip.editGroupId === source.clip.editGroupId);
        const inferred = {
          clipId: partner.clip.id,
          trackIndex: partner.trackIndex + (sameEditGroup ? trackDelta : 0),
          startFrame: partner.clip.startFrame + frameDelta,
          explicit: false
        };
        assertNonNegative(inferred.startFrame, `Move for linked clip ${partner.clip.id}`);
        desired.set(partner.clip.id, inferred);
        queue.push(inferred);
      }
    }

    const moving = [...desired.values()].map((target) => {
      const source = original.get(target.clipId)!;
      requireCompatibleTrack(timeline, target.trackIndex, source.clip.mediaType, `Move ${target.clipId}`);
      return { target, clip: source.clip };
    });

    // Remove the full selection before collision checks. This lets adjacent
    // cut pieces travel together without temporarily colliding with each
    // other while preserving collision protection against stationary clips.
    const movingIds = new Set(moving.map(({ clip }) => clip.id));
    for (const track of timeline.tracks) {
      track.clips = track.clips.filter((clip) => !movingIds.has(clip.id));
    }
    for (const { target, clip } of moving) {
      let resolvedTrackIndex = target.trackIndex;
      if (!trackRangeIsFree(timeline.tracks[resolvedTrackIndex], target.startFrame, clip.durationFrames)) {
        const hiddenLinkedAudio = !target.explicit
          && clip.mediaType === "audio"
          && clip.sourceClipType === "video"
          && Boolean(clip.linkGroupId);
        if (hiddenLinkedAudio) {
          resolvedTrackIndex = timeline.tracks.findIndex((track) =>
            track.type === "audio" && trackRangeIsFree(track, target.startFrame, clip.durationFrames)
          );
          if (resolvedTrackIndex < 0) {
            timeline.tracks.push(createTrack({ type: "audio" }));
            resolvedTrackIndex = timeline.tracks.length - 1;
          }
        } else {
          requireFreeTrackRange(timeline.tracks[resolvedTrackIndex], target.startFrame, clip.durationFrames, `Clip ${clip.id}`);
        }
      }
      clip.startFrame = target.startFrame;
      timeline.tracks[resolvedTrackIndex].clips.push(clip);
      applied.push({ clipId: clip.id, trackIndex: resolvedTrackIndex, startFrame: target.startFrame });
    }
    for (const track of timeline.tracks) sortTrack(track);
    ctx.replaceTimeline(timeline);
    return { moves: applied };
  });
}

export async function splitClips(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return ctx.edit("Split Clips", () => {
    const timeline = structuredClone(ctx.timeline);
    const created = splitLinkedClips(timeline, resolveSplits(timeline, args));
    ctx.replaceTimeline(timeline);
    return { createdClipIds: created };
  });
}

export async function rippleDeleteRanges(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ranges = frameRanges(args.ranges, "ranges");
  const units = (optionalString(args.units, "units") ?? "frames").toLowerCase();
  if (units !== "seconds") {
    // The ranges become clip start, duration and trim values as they are.
    for (const [index, range] of ranges.entries()) {
      intValue(range.start, `ranges[${index}][0]`);
      intValue(range.end, `ranges[${index}][1]`);
    }
  }
  const otherTracks = optionalString(args.otherTracks, "otherTracks") ?? "follow";
  if (otherTracks !== "follow" && otherTracks !== "keep") throw new ToolError("otherTracks must be 'follow' or 'keep'");
  return ctx.edit("Ripple Delete Ranges", () => {
    const timeline = structuredClone(ctx.timeline);
    let trackIndex: number;
    let frames = ranges;
    if (args.trackIndex !== undefined) {
      if (units !== "frames") throw new ToolError("trackIndex mode requires units='frames'");
      trackIndex = intValue(args.trackIndex, "trackIndex");
      requireTrackIndex(timeline, trackIndex);
    } else if (args.clipId !== undefined) {
      const clipId = stringValue(args.clipId, "clipId");
      const loc = findClip(timeline, clipId);
      if (!loc) throw new ToolError(`Clip not found: ${clipId}`);
      const clip = timeline.tracks[loc.trackIndex].clips[loc.clipIndex];
      trackIndex = loc.trackIndex;
      if (units === "seconds") {
        frames = ranges.flatMap((range) => sourceSecondsRangeToFrames(clip, range, timeline.fps) ?? []);
      }
    } else {
      throw new ToolError("Pass exactly one of trackIndex or clipId");
    }
    const deleted = rippleDeleteLinkedRanges(timeline, trackIndex, frames, { otherTracks });
    ctx.replaceTimeline(timeline);
    return {
      removedFrames: deleted.removedFrames,
      totalFrames: timelineTotalFrames(timeline),
      // Only worth a line when another track actually changed.
      ...(deleted.followedTrackIndexes.length > 0 ? { followedTrackIndexes: deleted.followedTrackIndexes } : {}),
      ...(deleted.removedClipIds.length > 0 ? { removedClipIds: deleted.removedClipIds } : {})
    };
  });
}

export async function setClipProperties(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipIds = stringArray(args.clipIds, "clipIds");
  if (clipIds.length === 0) throw new ToolError("Missing or empty 'clipIds' array");
  const timing = Object.fromEntries(
    ["durationFrames", "trimStartFrame", "trimEndFrame", "speed"]
      .filter((key) => args[key] !== undefined)
      .map((key) => [key, args[key]])
  );
  return ctx.edit("Set Clip Properties", () => {
    const timeline = structuredClone(ctx.timeline);
    const changed = new Set<string>();
    for (const clipId of clipIds) {
      const loc = findClip(timeline, clipId);
      if (!loc) throw new ToolError(`Clip not found: ${clipId}`);
      const clip = timeline.tracks[loc.trackIndex].clips[loc.clipIndex];
      applyClipProperties(clip, args);
      changed.add(clip.id);
      // A video and its linked audio must keep covering the same frames.
      if (clip.linkGroupId && Object.keys(timing).length > 0) {
        for (const partner of clipsInLinkGroup(timeline, clip.linkGroupId)) {
          if (changed.has(partner.clip.id) || clipIds.includes(partner.clip.id)) continue;
          applyClipProperties(partner.clip, timing);
          changed.add(partner.clip.id);
        }
      }
    }
    for (const track of timeline.tracks) {
      for (const clip of track.clips.filter((candidate) => changed.has(candidate.id))) {
        const blocker = track.clips.find((other) =>
          other.id !== clip.id && other.startFrame < clipEndFrame(clip) && clipEndFrame(other) > clip.startFrame
        );
        if (blocker) {
          throw new ToolError(
            `Clip ${clip.id} would overlap clip ${blocker.id} on its track. Move or trim the neighbouring clip first.`
          );
        }
      }
    }
    ctx.replaceTimeline(timeline);
    return { updatedClipIds: [...changed] };
  });
}

export async function setKeyframes(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipId = stringValue(args.clipId, "clipId");
  const property = stringValue(args.property, "property");
  const rows = arrayValue(args.keyframes, "keyframes");
  return ctx.edit("Set Keyframes", () => {
    const timeline = structuredClone(ctx.timeline);
    const loc = findClip(timeline, clipId);
    if (!loc) throw new ToolError(`Clip not found: ${clipId}`);
    const clip = timeline.tracks[loc.trackIndex].clips[loc.clipIndex];
    setClipKeyframes(clip, property, rows);
    ctx.replaceTimeline(timeline);
    return { clipId, property, keyframeCount: rows.length };
  });
}

function resolveSplits(timeline: Timeline, args: Record<string, unknown>): SplitRequest[] {
  if (args.splits !== undefined) {
    return objectArray(args.splits, "splits").map((split, index) => ({
      clipId: stringValue(split.clipId, `splits[${index}].clipId`),
      atFrame: intValue(split.atFrame, `splits[${index}].atFrame`)
    }));
  }
  const trackIndex = intValue(args.trackIndex, "trackIndex");
  const track = requireTrackIndex(timeline, trackIndex);
  return numberArray(args.frames, "frames").map((frame) => {
    const atFrame = intValue(frame, "frames[]");
    const clip = track.clips.find((candidate) => atFrame > candidate.startFrame && atFrame < clipEndFrame(candidate));
    if (!clip) throw new ToolError(`No clip on track ${trackIndex} contains frame ${atFrame}`);
    return { clipId: clip.id, atFrame };
  });
}
