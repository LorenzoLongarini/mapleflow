import fs from "node:fs/promises";
import path from "node:path";
import { clearRegion } from "../../core/clipEdits.js";
import { projectConstants } from "../../core/constants.js";
import { ToolError } from "../../core/errors.js";
import { requireCompatibleTrack, requireFreeTrackRange, sortTrack } from "../../core/tracks.js";
import { createClip, createTrack, createTransform, type MediaManifestEntry } from "../../core/types.js";
import { assertNonNegative, assertPositive, intValue, numberValue, objectArray, optionalInt, optionalString, stringValue } from "./args.js";
import { textStyleFromArgs, transformFromArgs } from "./clipProperties.js";
import type { SessionContext } from "./context.js";

export async function addTexts(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const entries = objectArray(args.entries, "entries");
  if (entries.length === 0) throw new ToolError("Missing or empty 'entries' array");
  const hasTrack = entries.map((entry) => entry.trackIndex !== undefined);
  if (hasTrack.some(Boolean) && !hasTrack.every(Boolean)) {
    throw new ToolError("Mixed trackIndex: set it on every entry or omit it on every entry.");
  }
  return ctx.edit("Add Texts", () => {
    const timeline = structuredClone(ctx.timeline);
    if (!hasTrack[0]) timeline.tracks.unshift(createTrack({ type: "text", displayHeight: 68 }));
    const added: string[] = [];
    for (const [index, entry] of entries.entries()) {
      const trackIndex = entry.trackIndex === undefined ? 0 : intValue(entry.trackIndex, `entries[${index}].trackIndex`);
      requireCompatibleTrack(timeline, trackIndex, "text", `entries[${index}].trackIndex`);
      const startFrame = intValue(entry.startFrame, `entries[${index}].startFrame`);
      const durationFrames = intValue(entry.durationFrames, `entries[${index}].durationFrames`);
      assertNonNegative(startFrame, `entries[${index}].startFrame`);
      assertPositive(durationFrames, `entries[${index}].durationFrames`);
      const style = textStyleFromArgs(entry);
      const transform = transformFromArgs(entry.transform, createTransform());
      if (entry.overwrite === true) {
        clearRegion(timeline.tracks[trackIndex], startFrame, startFrame + durationFrames);
      } else {
        requireFreeTrackRange(timeline.tracks[trackIndex], startFrame, durationFrames, `entries[${index}]`);
      }
      const clip = createClip({
        mediaRef: `text:${crypto.randomUUID()}`,
        mediaType: "text",
        sourceClipType: "text",
        startFrame,
        durationFrames,
        textContent: stringValue(entry.content, `entries[${index}].content`),
        textStyle: style,
        transform
      });
      timeline.tracks[trackIndex].clips.push(clip);
      sortTrack(timeline.tracks[trackIndex]);
      added.push(clip.id);
    }
    ctx.replaceTimeline(timeline);
    return { addedClipIds: added };
  });
}

export async function addCaptions(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const usingSegments = args.entries === undefined && args.segments !== undefined;
  const rawEntries = usingSegments ? args.segments : args.entries;
  const entries = objectArray(rawEntries, usingSegments ? "segments" : "entries");
  if (entries.length === 0) throw new ToolError("Missing or empty 'entries' array");
  const captionGroupId = optionalString(args.captionGroupId, "captionGroupId") ?? `captions:${crypto.randomUUID()}`;
  const topLevelTrackIndex = optionalInt(args.trackIndex, "trackIndex");
  const hasEntryTrack = entries.map((entry) => entry.trackIndex !== undefined);
  if (topLevelTrackIndex !== undefined && hasEntryTrack.some(Boolean)) {
    throw new ToolError("Set trackIndex at the top level or on every entry, not both.");
  }
  if (topLevelTrackIndex === undefined && hasEntryTrack.some(Boolean) && !hasEntryTrack.every(Boolean)) {
    throw new ToolError("Mixed trackIndex: set it on every entry or omit it on every entry.");
  }
  const replaceGroup = Boolean(args.replaceGroup);
  return ctx.edit("Add Captions", async () => {
    const timeline = structuredClone(ctx.timeline);
    const manifest = structuredClone(ctx.manifest);
    const captionMediaId = optionalString(args.mediaRef, "mediaRef") ?? crypto.randomUUID();
    const captionFilename = `subtitles-${captionMediaId.slice(0, 8)}.json`;
    const captionRelativePath = `${projectConstants.mediaDirectoryName}/${captionFilename}`;
    let defaultTrackIndex = topLevelTrackIndex;
    if (defaultTrackIndex === undefined && !hasEntryTrack[0]) {
      timeline.tracks.unshift(createTrack({ type: "text", displayHeight: 68 }));
      defaultTrackIndex = 0;
    }
    if (replaceGroup) {
      for (const track of timeline.tracks) {
        track.clips = track.clips.filter((clip) => clip.captionGroupId !== captionGroupId);
      }
    }
    const added: string[] = [];
    for (const [index, entry] of entries.entries()) {
      const trackIndex = entry.trackIndex === undefined
        ? intValue(defaultTrackIndex, `entries[${index}].trackIndex`)
        : intValue(entry.trackIndex, `entries[${index}].trackIndex`);
      requireCompatibleTrack(timeline, trackIndex, "text", `entries[${index}].trackIndex`);
      const { startFrame, durationFrames } = captionTimingFromEntry(entry, timeline.fps, index);
      const content = optionalString(entry.content, `entries[${index}].content`)
        ?? optionalString(entry.text, `entries[${index}].text`);
      if (!content) throw new ToolError(`entries[${index}].content or entries[${index}].text is required`);
      const style = textStyleFromArgs({ ...args, ...entry });
      const transform = transformFromArgs(entry.transform ?? args.transform, createTransform());
      if (entry.overwrite === true) {
        clearRegion(timeline.tracks[trackIndex], startFrame, startFrame + durationFrames);
      } else {
        requireFreeTrackRange(timeline.tracks[trackIndex], startFrame, durationFrames, `entries[${index}]`);
      }
      const clip = createClip({
        mediaRef: captionMediaId,
        mediaType: "text",
        sourceClipType: "text",
        startFrame,
        durationFrames,
        captionGroupId,
        textContent: content,
        textStyle: style,
        transform
      });
      timeline.tracks[trackIndex].clips.push(clip);
      sortTrack(timeline.tracks[trackIndex]);
      added.push(clip.id);
    }
    const transcriptSegments = entries.map((entry, index) => {
      const timing = captionTimingFromEntry(entry, timeline.fps, index);
      const text = optionalString(entry.content, `entries[${index}].content`)
        ?? optionalString(entry.text, `entries[${index}].text`)
        ?? "";
      return {
        start: timing.startFrame / timeline.fps,
        end: (timing.startFrame + timing.durationFrames) / timeline.fps,
        text
      };
    });
    const duration = transcriptSegments.reduce((maximum, segment) => Math.max(maximum, segment.end), 0);
    const existingMediaIndex = manifest.entries.findIndex((entry) => entry.id === captionMediaId);
    const preserveMedia = args.preserveMedia === true && existingMediaIndex >= 0;
    if (!preserveMedia) {
      const mediaEntry: MediaManifestEntry = {
        id: captionMediaId,
        name: optionalString(args.mediaName, "mediaName") ?? "Generated subtitles",
        type: "text",
        source: { project: { relativePath: captionRelativePath } },
        duration,
        transcriptSegments
      };
      if (existingMediaIndex >= 0) manifest.entries[existingMediaIndex] = mediaEntry;
      else manifest.entries.push(mediaEntry);
    }
    if (ctx.projectPath && !preserveMedia) {
      const mediaDirectory = path.join(ctx.projectPath, projectConstants.mediaDirectoryName);
      await fs.mkdir(mediaDirectory, { recursive: true });
      await fs.writeFile(
        path.join(mediaDirectory, captionFilename),
        `${JSON.stringify({ version: 1, captionGroupId, segments: transcriptSegments }, null, 2)}\n`,
        "utf8"
      );
    }
    ctx.replaceManifest(manifest);
    ctx.replaceTimeline(timeline);
    return { addedClipIds: added, captionGroupId, mediaRef: captionMediaId, trackIndex: defaultTrackIndex };
  });
}

function captionTimingFromEntry(
  entry: Record<string, unknown>,
  fps: number,
  index: number
): { startFrame: number; durationFrames: number } {
  const startFrame = entry.startFrame === undefined
    ? secondsToFrame(numberValue(entry.startSeconds ?? entry.start, `entries[${index}].startSeconds`), fps)
    : intValue(entry.startFrame, `entries[${index}].startFrame`);
  assertNonNegative(startFrame, `entries[${index}].startFrame`);

  let durationFrames: number;
  if (entry.durationFrames !== undefined) {
    durationFrames = intValue(entry.durationFrames, `entries[${index}].durationFrames`);
  } else if (entry.endFrame !== undefined) {
    durationFrames = intValue(entry.endFrame, `entries[${index}].endFrame`) - startFrame;
  } else if (entry.durationSeconds !== undefined) {
    durationFrames = secondsToFrame(numberValue(entry.durationSeconds, `entries[${index}].durationSeconds`), fps);
  } else if (entry.duration !== undefined) {
    durationFrames = secondsToFrame(numberValue(entry.duration, `entries[${index}].duration`), fps);
  } else {
    durationFrames = secondsToFrame(numberValue(entry.endSeconds ?? entry.end, `entries[${index}].endSeconds`), fps) - startFrame;
  }
  assertPositive(durationFrames, `entries[${index}].durationFrames`);
  return { startFrame, durationFrames };
}

function secondsToFrame(seconds: number, fps: number): number {
  return Math.round(seconds * fps);
}
