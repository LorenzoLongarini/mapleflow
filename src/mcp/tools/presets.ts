import * as z from "zod/v4";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { deletePreset, listInputFiles, listPresets, readPreset, savePreset } from "../../app/presets.js";
import { maxPreviewFonts, renderFontPreview } from "../../media/fontPreview.js";
import { listInstalledFonts } from "../../media/fonts.js";
import { hexColor, placement, textStyle } from "../schemas.js";
import { ToolOutput, type Toolkit } from "../toolkit.js";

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
  folders: z
    .object({
      input: z.string().optional().describe("Folder the raw recordings are in (full path)."),
      output: z.string().optional().describe("Folder exports go to (full path).")
    })
    .optional(),
  rules: z.array(z.string()).optional().describe("Editorial rules to follow when editing with this preset.")
});

export function registerPresetTools(tools: Toolkit): void {
  const { session } = tools;

  tools.edit(
    "presets",
    "The user's saved standards for a kind of video: project format, named text styles, dead-air cut settings, "
      + "input and output folders, and editorial rules. "
      + "Actions: 'list'; 'get' one; 'save' (creates, or replaces the one with that id); 'delete'; 'apply' sets the "
      + "open project's format and the export folder from the preset and returns its styles, rules and the newest "
      + "files of its input folder. A preset is a starting point: what the user asks for in this video wins, and "
      + "is saved into the preset only when they say so.",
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
          session.setExportDirectory(preset.folders?.output);
          const input = preset.folders?.input ? await inputFolder(preset.folders.input) : {};
          const styles = Object.entries(preset.textStyles ?? {});
          const withoutFont = styles.filter(([, style]) => !style.fontName).map(([name]) => name);
          return {
            applied: preset.id,
            project: preset.project,
            textStyles: preset.textStyles,
            // A style without a font is a font the user picks per video.
            ...(withoutFont.length > 0 ? { chooseFontFor: withoutFont } : {}),
            silence: preset.silence,
            folders: preset.folders,
            ...input,
            rules: preset.rules
          };
        }
      }
    }
  );

  tools.read(
    "fonts",
    "Fonts for text and captions. 'list' returns the fonts installed on this computer, optionally filtered by "
      + "`query`. 'preview' draws `sample` in each of `fontNames` on one sheet and saves it as an image, so the user "
      + `chooses a font by looking at it instead of by name. Up to ${maxPreviewFonts} fonts per sheet.`,
    {
      action: z.enum(["list", "preview"]),
      query: z.string().optional().describe("list: only fonts whose name contains this."),
      fontNames: z.array(z.string()).min(1).max(maxPreviewFonts).optional(),
      sample: z.string().max(60).optional().describe("preview: the words to draw, ideally a real line of the video."),
      outputPath: z.string().optional().describe("preview: where to save the PNG (default: a temporary file).")
    },
    async (args) => {
      if (args.action === "list") {
        const query = (args.query as string | undefined)?.trim().toLowerCase();
        const fonts = await listInstalledFonts({ refresh: true });
        return { fonts: query ? fonts.filter((font) => font.toLowerCase().includes(query)) : fonts };
      }
      const fontNames = args.fontNames as string[] | undefined;
      if (!fontNames) throw new Error("Pass fontNames: the fonts to compare.");
      await listInstalledFonts({ refresh: true });
      const outputPath = (args.outputPath as string | undefined)
        ?? path.join(os.tmpdir(), "mapleflow-font-previews", `fonts-${Date.now()}.png`);
      const preview = await renderFontPreview(fontNames, (args.sample as string | undefined) ?? "", outputPath);
      const notInstalled = preview.missing.length > 0 ? { notInstalled: preview.missing } : {};
      if (preview.shown.length === 0) return { shown: [], ...notInstalled };
      const sheet = await sharp(await fs.readFile(preview.outputPath))
        .resize({ width: 1200, withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toBuffer();
      return new ToolOutput(
        { shown: preview.shown, ...notInstalled, image: preview.outputPath },
        [{ type: "image", data: sheet.toString("base64"), mimeType: "image/jpeg" }]
      );
    }
  );
}

/** The newest media files of the input folder; a missing folder is reported, not fatal. */
async function inputFolder(folder: string): Promise<Record<string, unknown>> {
  try {
    const { files, more } = await listInputFiles(folder);
    return { inputFiles: files, ...(more > 0 ? { olderInputFiles: more } : {}) };
  } catch (error) {
    return { inputFolderProblem: error instanceof Error ? error.message : String(error) };
  }
}

function requireId(id: string | undefined): string {
  if (!id) throw new Error("Pass the preset id.");
  return id;
}
