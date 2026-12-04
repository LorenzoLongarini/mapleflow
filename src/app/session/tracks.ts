import { ToolError } from "../../core/errors.js";
import { retimeTimeline } from "../../core/retime.js";
import { timelineTotalFrames } from "../../core/timeline.js";
import { expandLinkedClipIds, requireTrackIndex } from "../../core/tracks.js";
import { createTrack, type ClipType } from "../../core/types.js";
import { assertPositive, clipTypeValue, intValue, numberArray, numberValue, objectArray, optionalInt, stringValue } from "./args.js";
import type { SessionContext } from "./context.js";

export async function setProjectSettings(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const fps = optionalInt(args.fps, "fps");
  const width = optionalInt(args.width, "width");
  const height = optionalInt(args.height, "height");
  const backgroundColor = args.backgroundColor === undefined
    ? undefined
    : timelineBackgroundColor(stringValue(args.backgroundColor, "backgroundColor"));
  if (fps !== undefined && fps <= 0) throw new ToolError("fps must be > 0");
  if (width !== undefined && width <= 0) throw new ToolError("width must be > 0");
  if (height !== undefined && height <= 0) throw new ToolError("height must be > 0");

  return ctx.edit("Set Project Settings", () => {
    const timeline = structuredClone(ctx.timeline);
    if (fps !== undefined) timeline.fps = fps;
    if (width !== undefined) timeline.width = width;
    if (height !== undefined) timeline.height = height;
    if (backgroundColor !== undefined) timeline.backgroundColor = backgroundColor;
    timeline.settingsConfigured = true;
    ctx.replaceTimeline(timeline);
    return {
      fps: timeline.fps,
      width: timeline.width,
      height: timeline.height,
      backgroundColor: timeline.backgroundColor,
      settingsConfigured: timeline.settingsConfigured
    };
  });
}

export async function changeSpeed(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const factor = numberValue(args.factor, "factor");
  if (factor < 0.25 || factor > 4) throw new ToolError("factor must be between 0.25 and 4");
  return ctx.edit("Change Speed", () => {
    const timeline = structuredClone(ctx.timeline);
    const totalFramesBefore = timelineTotalFrames(timeline);
    if (totalFramesBefore === 0) throw new ToolError("The timeline is empty.");
    retimeTimeline(timeline, factor);
    ctx.replaceTimeline(timeline);
    return { factor, totalFramesBefore, totalFrames: timelineTotalFrames(timeline) };
  });
}

export async function addTracks(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const entries = args.entries === undefined
    ? [{ type: args.type, index: args.index ?? args.trackIndex, displayHeight: args.displayHeight }]
    : objectArray(args.entries, "entries");
  if (entries.length === 0) throw new ToolError("Missing or empty 'entries' array");
  return ctx.edit("Add Tracks", () => {
    const timeline = structuredClone(ctx.timeline);
    const added: Array<{ trackId: string; trackIndex: number; type: ClipType }> = [];
    for (const [entryIndex, entry] of entries.entries()) {
      const type = clipTypeValue(entry.type ?? "video", `entries[${entryIndex}].type`);
      const insertIndex = optionalInt(entry.index ?? entry.trackIndex, `entries[${entryIndex}].index`) ?? timeline.tracks.length;
      if (insertIndex < 0 || insertIndex > timeline.tracks.length) {
        throw new ToolError(`entries[${entryIndex}].index ${insertIndex} out of range (0..${timeline.tracks.length})`);
      }
      const displayHeight = optionalInt(entry.displayHeight, `entries[${entryIndex}].displayHeight`);
      if (displayHeight !== undefined) assertPositive(displayHeight, `entries[${entryIndex}].displayHeight`);
      const track = createTrack({ type, ...(displayHeight !== undefined ? { displayHeight } : {}) });
      timeline.tracks.splice(insertIndex, 0, track);
      added.push({ trackId: track.id, trackIndex: insertIndex, type });
    }
    ctx.replaceTimeline(timeline);
    return { addedTracks: added, totalTracks: timeline.tracks.length };
  });
}

export async function removeTracks(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const indexes = numberArray(args.trackIndexes, "trackIndexes").map((value) => intValue(value, "trackIndexes[]"));
  if (indexes.length === 0) throw new ToolError("Missing or empty 'trackIndexes' array");
  return ctx.edit("Remove Tracks", () => {
    const timeline = structuredClone(ctx.timeline);
    const unique = [...new Set(indexes)].sort((a, b) => b - a);
    for (const index of unique) requireTrackIndex(timeline, index);
    const removed = unique.map((index) => timeline.tracks[index].id);
    // Video and source audio form one editorial lane. Removing the visual
    // track must also remove linked audio clips even though they live on an
    // internal audio track for mixing/export purposes.
    const removedClipIds = new Set(unique.flatMap((index) => timeline.tracks[index].clips.map((clip) => clip.id)));
    const expandedRemovedClipIds = expandLinkedClipIds(timeline, removedClipIds);
    for (const index of unique) timeline.tracks.splice(index, 1);
    for (const track of timeline.tracks) {
      track.clips = track.clips.filter((clip) => !expandedRemovedClipIds.has(clip.id));
    }
    ctx.replaceTimeline(timeline);
    return { removedTrackIds: removed, removedClipIds: [...expandedRemovedClipIds] };
  });
}

export async function moveTracks(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const fromTrack = intValue(args.fromTrack, "fromTrack");
  const toTrack = intValue(args.toTrack, "toTrack");
  return ctx.edit("Reorder Tracks", () => {
    const timeline = structuredClone(ctx.timeline);
    requireTrackIndex(timeline, fromTrack);
    requireTrackIndex(timeline, toTrack);
    if (fromTrack === toTrack) {
      return { trackId: timeline.tracks[fromTrack].id, fromTrack, toTrack };
    }
    const [track] = timeline.tracks.splice(fromTrack, 1);
    timeline.tracks.splice(toTrack, 0, track);
    ctx.replaceTimeline(timeline);
    return { trackId: track.id, fromTrack, toTrack };
  });
}

export async function setTrackProperties(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const trackIndex = intValue(args.trackIndex, "trackIndex");
  return ctx.edit("Set Track Properties", () => {
    const timeline = structuredClone(ctx.timeline);
    const track = requireTrackIndex(timeline, trackIndex);
    if (args.muted !== undefined) track.muted = Boolean(args.muted);
    if (args.hidden !== undefined) track.hidden = Boolean(args.hidden);
    if (args.syncLocked !== undefined) track.syncLocked = Boolean(args.syncLocked);
    if (args.displayHeight !== undefined) {
      const displayHeight = intValue(args.displayHeight, "displayHeight");
      assertPositive(displayHeight, "displayHeight");
      track.displayHeight = displayHeight;
    }
    ctx.replaceTimeline(timeline);
    return {
      trackIndex,
      muted: track.muted,
      hidden: track.hidden,
      syncLocked: track.syncLocked,
      displayHeight: track.displayHeight
    };
  });
}

function timelineBackgroundColor(value: string): string {
  const hex = value.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) {
    throw new ToolError("backgroundColor must be a #RRGGBB color.");
  }
  return `#${hex.toLowerCase()}`;
}
