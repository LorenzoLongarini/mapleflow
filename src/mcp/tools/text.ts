import * as z from "zod/v4";
import { presetTextStyle, readPreset, type TextStylePreset } from "../../app/presets.js";
import { frame, frameCount, placement, presetStyle, textStyle } from "../schemas.js";
import type { ToolArgs, Toolkit } from "../toolkit.js";

export function registerTextTools(tools: Toolkit): void {
  const { session } = tools;

  tools.edit(
    "add_texts",
    "Adds text clips. Without trackIndex a new text track is created on top. Name a preset text style to reuse the "
      + "user's saved look; fields set on an entry override it.",
    {
      ...presetStyle,
      entries: z
        .array(
          z.object({
            content: z.string(),
            startFrame: frame,
            durationFrames: frameCount,
            trackIndex: z.number().int().min(0).optional(),
            overwrite: z.boolean().optional(),
            transform: placement.optional(),
            ...textStyle
          })
        )
        .min(1)
    },
    async (args) => {
      const style = await namedStyle(args);
      const entries = (args.entries as ToolArgs[]).map((entry) => withStyle(entry, style));
      return session.addTexts({ entries });
    }
  );

  tools.edit(
    "add_captions",
    "Adds subtitles as one caption group of text clips. Pass `rows` exactly as get_transcript returns its segments "
      + "([startSeconds, endSeconds, text]), or `entries` in frames. Style fields apply to the whole group. To "
      + "restyle or retime existing captions, pass their captionGroupId with replaceGroup.",
    {
      rows: z.array(z.tuple([z.number(), z.number(), z.string()])).optional(),
      offsetSeconds: z.number().optional().describe("Added to every row, e.g. a transcript's timelineOffsetSeconds."),
      entries: z
        .array(z.object({ text: z.string(), startFrame: frame, durationFrames: frameCount }))
        .optional(),
      trackIndex: z.number().int().min(0).optional(),
      captionGroupId: z.string().optional(),
      replaceGroup: z.boolean().optional(),
      transform: placement.optional(),
      ...textStyle,
      ...presetStyle
    },
    async (args) => {
      const { rows, offsetSeconds, entries, preset: _preset, style: _style, ...group } = args;
      const offset = (offsetSeconds as number | undefined) ?? 0;
      const captionEntries = rows
        ? (rows as Array<[number, number, string]>).map(([start, end, text]) => ({
            text,
            startSeconds: start + offset,
            endSeconds: end + offset
          }))
        : entries;
      if (!Array.isArray(captionEntries) || captionEntries.length === 0) {
        throw new Error("Pass caption rows or entries.");
      }
      return session.addCaptions({ ...withStyle(group, await namedStyle(args)), entries: captionEntries });
    }
  );
}

async function namedStyle(args: ToolArgs): Promise<TextStylePreset | undefined> {
  if (args.preset === undefined && args.style === undefined) return undefined;
  if (typeof args.preset !== "string" || typeof args.style !== "string") {
    throw new Error("Pass both preset and style to use a saved text style.");
  }
  return presetTextStyle(await readPreset(args.preset), args.style);
}

/** Preset values are the defaults; whatever the caller set explicitly wins. */
function withStyle(target: ToolArgs, style: TextStylePreset | undefined): ToolArgs {
  if (!style) return target;
  const merged: ToolArgs = { ...style, ...target };
  if (style.transform || target.transform) {
    merged.transform = { ...style.transform, ...(target.transform as object | undefined) };
  }
  // A box passed with the call adjusts the preset's box; `false` removes it.
  if (isRecord(style.box) && isRecord(target.box)) merged.box = { ...style.box, ...target.box };
  return merged;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
