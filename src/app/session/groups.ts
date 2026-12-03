import { ToolError } from "../../core/errors.js";
import { clipEndFrame } from "../../core/timeline.js";
import { allClips } from "../../core/tracks.js";
import { stringArray } from "./args.js";
import type { SessionContext } from "./context.js";

export async function groupClips(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipIds = stringArray(args.clipIds, "clipIds");
  if (clipIds.length < 2) throw new ToolError("Select at least two clips to create a group.");
  return ctx.edit("Group Clips", () => {
    const timeline = structuredClone(ctx.timeline);
    const requested = new Set(clipIds);
    const existingGroupIds = new Set(
      allClips(timeline)
        .filter(({ clip }) => requested.has(clip.id) && clip.editGroupId)
        .map(({ clip }) => clip.editGroupId!)
    );
    const primaryMembers = allClips(timeline)
      .filter(({ clip }) => requested.has(clip.id) || (clip.editGroupId && existingGroupIds.has(clip.editGroupId)));
    if (primaryMembers.length < 2) throw new ToolError("Select at least two existing clips to create a group.");
    for (const clipId of requested) {
      if (!primaryMembers.some(({ clip }) => clip.id === clipId)) throw new ToolError(`Clip not found: ${clipId}`);
    }
    const primaryIds = new Set(primaryMembers.map(({ clip }) => clip.id));
    const internalCuts = new Set<number>();
    for (const track of timeline.tracks) {
      const selected = track.clips
        .filter((clip) => primaryIds.has(clip.id))
        .sort((a, b) => a.startFrame - b.startFrame);
      for (let index = 0; index < selected.length - 1; index += 1) {
        if (clipEndFrame(selected[index]) === selected[index + 1].startFrame) {
          internalCuts.add(selected[index + 1].startFrame);
        }
      }
    }
    const legacyOverlayRefs = new Set(
      ctx.manifest.entries
        .filter((entry) => entry.type === "image" && (entry.name === "Flash" || entry.name === "Dip to Black"))
        .map((entry) => entry.id)
    );
    const transitionOverlays = allClips(timeline).filter(({ clip }) =>
      (clip.generatedRole === "transition-overlay" && clip.sourceClipId && primaryIds.has(clip.sourceClipId))
      || (
        legacyOverlayRefs.has(clip.mediaRef)
        && [...internalCuts].some((frame) => clip.startFrame <= frame && clipEndFrame(clip) >= frame)
      )
    );
    const members = [...new Map(
      [...primaryMembers, ...transitionOverlays].map((entry) => [entry.clip.id, entry])
    ).values()];
    const editGroupId = `group:${crypto.randomUUID()}`;
    for (const { clip } of members) clip.editGroupId = editGroupId;
    ctx.replaceTimeline(timeline);
    return { editGroupId, clipIds: members.map(({ clip }) => clip.id) };
  });
}

export async function ungroupClips(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipIds = stringArray(args.clipIds, "clipIds");
  if (clipIds.length === 0) throw new ToolError("Missing or empty 'clipIds' array");
  return ctx.edit("Ungroup Clips", () => {
    const timeline = structuredClone(ctx.timeline);
    const requested = new Set(clipIds);
    const groupIds = new Set(
      allClips(timeline)
        .filter(({ clip }) => requested.has(clip.id) && clip.editGroupId)
        .map(({ clip }) => clip.editGroupId!)
    );
    if (groupIds.size === 0) throw new ToolError("The selected clips are not grouped.");
    const ungrouped: string[] = [];
    for (const { clip } of allClips(timeline)) {
      if (!clip.editGroupId || !groupIds.has(clip.editGroupId)) continue;
      clip.editGroupId = undefined;
      ungrouped.push(clip.id);
    }
    ctx.replaceTimeline(timeline);
    return { editGroupIds: [...groupIds], clipIds: ungrouped };
  });
}
