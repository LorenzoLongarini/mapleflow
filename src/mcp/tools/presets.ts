import * as z from "zod/v4";
import { deletePreset, listPresets, readPreset, savePreset } from "../../app/presets.js";
import { hexColor, placement, textStyle } from "../schemas.js";
import type { Toolkit } from "../toolkit.js";

const presetSchema = z.object({
  name: z.string(),
  description: z.string().optional().describe("One line: which videos this preset is for."),
  project: z
    .object({
      fps: z.number().int().positive().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      backgroundColor: hexColor.optional()
    })
    .optional(),
  textStyles: z
    .record(z.string(), z.object({ ...textStyle, transform: placement.optional() }))
    .optional()
    .describe("Named styles such as 'title' or 'caption'."),
  // Validated by the preset store; spelling the fields out here would repeat detect_silence's schema.
  silence: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Settings of detect_silence to use when it is given this preset."),
  rules: z.array(z.string()).optional().describe("Editorial rules to follow when editing with this preset.")
});

export function registerPresetTools(tools: Toolkit): void {
  const { session } = tools;

  tools.edit(
    "presets",
    "The user's saved standards for a kind of video: project format, named text styles, dead-air cut settings and "
      + "editorial rules. "
      + "Actions: 'list'; 'get' one; 'save' (creates, or replaces the one with that id); 'delete'; 'apply' sets the "
      + "open project's format from the preset and returns its styles and rules, which you then follow.",
    {
      action: z.enum(["list", "get", "save", "delete", "apply"]),
      id: z.string().optional(),
      preset: presetSchema.optional()
    },
    async (args) => {
      const id = args.id as string | undefined;
      switch (args.action) {
        case "list":
          return {
            presets: (await listPresets()).map(({ id: presetId, name, description }) => ({
              id: presetId,
              name,
              ...(description ? { description } : {})
            }))
          };
        case "save":
          if (!args.preset) throw new Error("Pass the preset to save.");
          return savePreset(args.preset, id);
        case "delete":
          return { deleted: await deletePreset(requireId(id)) };
        case "get":
          return readPreset(requireId(id));
        default: {
          const preset = await readPreset(requireId(id));
          if (preset.project) await session.setProjectSettings({ ...preset.project });
          return {
            applied: preset.id,
            project: preset.project,
            textStyles: preset.textStyles,
            silence: preset.silence,
            rules: preset.rules
          };
        }
      }
    }
  );
}

function requireId(id: string | undefined): string {
  if (!id) throw new Error("Pass the preset id.");
  return id;
}
