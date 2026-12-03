import { ToolError } from "../../core/errors.js";
import { findClip } from "../../core/tracks.js";
import type { Clip, Timeline } from "../../core/types.js";
import { objectValue, stringArray, stringValue } from "./args.js";
import type { SessionContext } from "./context.js";

export async function applyEffect(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipIds = stringArray(args.clipIds, "clipIds");
  const type = stringValue(args.type, "type");
  const params = effectParams(objectValue(args.params ?? {}, "params"));
  return ctx.edit("Apply Effect", () => {
    const timeline = structuredClone(ctx.timeline);
    const applied = visualClips(timeline, clipIds);
    for (const clip of applied) clip.effects = upsertEffect(clip.effects, type, params);
    ctx.replaceTimeline(timeline);
    return { clipIds: applied.map((clip) => clip.id), effectType: type };
  });
}

export async function removeEffect(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipIds = stringArray(args.clipIds, "clipIds");
  const type = stringValue(args.type, "type").toLowerCase();
  return ctx.edit("Remove Effect", () => {
    const timeline = structuredClone(ctx.timeline);
    for (const clipId of clipIds) {
      const loc = findClip(timeline, clipId);
      if (!loc) throw new ToolError(`Clip not found: ${clipId}`);
      const clip = timeline.tracks[loc.trackIndex].clips[loc.clipIndex];
      clip.effects = (clip.effects ?? []).filter((effect) => effect.type.toLowerCase() !== type);
      if (clip.effects.length === 0) clip.effects = undefined;
    }
    ctx.replaceTimeline(timeline);
    return { clipIds, removedEffectType: type };
  });
}

export async function applyColor(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipIds = stringArray(args.clipIds, "clipIds");
  const params = effectParams(args.params ? objectValue(args.params, "params") : args);
  return ctx.edit("Apply Color", () => {
    const timeline = structuredClone(ctx.timeline);
    const applied = visualClips(timeline, clipIds);
    for (const clip of applied) clip.effects = upsertEffect(clip.effects, "color", params);
    ctx.replaceTimeline(timeline);
    return { clipIds: applied.map((clip) => clip.id), params };
  });
}

/**
 * The clips an effect on the picture applies to. A selection usually carries
 * the audio clip linked to a video; an effect stored there does nothing and
 * only shows up later as a stray entry on the audio.
 */
function visualClips(timeline: Timeline, clipIds: string[]): Clip[] {
  const clips = clipIds.map((clipId) => {
    const loc = findClip(timeline, clipId);
    if (!loc) throw new ToolError(`Clip not found: ${clipId}`);
    return timeline.tracks[loc.trackIndex].clips[loc.clipIndex];
  });
  const visual = clips.filter((clip) => clip.mediaType !== "audio");
  if (clips.length > 0 && visual.length === 0) throw new ToolError("Picture effects apply to video, image and text clips, not to audio.");
  return visual;
}

export function inspectColor(ctx: SessionContext, args: Record<string, unknown>): Record<string, unknown> {
  const clipId = stringValue(args.clipId, "clipId");
  const loc = findClip(ctx.timeline, clipId);
  if (!loc) throw new ToolError(`Clip not found: ${clipId}`);
  const clip = ctx.timeline.tracks[loc.trackIndex].clips[loc.clipIndex];
  return {
    clipId,
    effects: (clip.effects ?? []).filter((effect) => effect.type === "color" || effect.type.startsWith("color"))
  };
}

function effectParams(input: Record<string, unknown>): Record<string, { value?: number; string?: string }> {
  const params: Record<string, { value?: number; string?: string }> = {};
  for (const [key, value] of Object.entries(input)) {
    if (["clipIds", "type", "params"].includes(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) params[key] = { value };
    if (typeof value === "string") params[key] = { string: value };
  }
  return params;
}

function upsertEffect(
  effects: Clip["effects"] | undefined,
  type: string,
  params: Record<string, { value?: number; string?: string }>
): Clip["effects"] {
  const current = effects ?? [];
  const existing = current.find((effect) => effect.type.toLowerCase() === type.toLowerCase());
  if (!existing) return [...current, { id: crypto.randomUUID(), type, enabled: true, params }];
  return current.map((effect) =>
    effect.id === existing.id
      ? { ...effect, type: existing.type, enabled: true, params }
      : effect
  );
}
