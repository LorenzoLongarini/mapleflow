import sharp from "sharp";
import * as z from "zod/v4";
import { formatTimeline } from "../format.js";
import { frame, hexColor } from "../schemas.js";
import { ToolOutput, type ImageBlock, type Toolkit } from "../toolkit.js";

const maxInspectedFrames = 6;

export function registerTimelineTools(tools: Toolkit): void {
  const { session } = tools;

  tools.read(
    "get_timeline",
    "Project format and tracks. Each clip is a row in clipColumns order; `props` holds only what differs from the "
      + "defaults (trims, speed, volume, opacity, fades, transform, text, effects, group ids). On a long timeline ask "
      + "for detail 'summary' first, then read a frame window or single tracks.",
    {
      detail: z.enum(["full", "summary"]).optional(),
      startFrame: frame.optional(),
      endFrame: z.number().int().positive().optional(),
      trackIndexes: z.array(z.number().int().min(0)).optional()
    },
    (args) =>
      formatTimeline(
        session.getTimeline({
          startFrame: args.startFrame as number | undefined,
          endFrame: args.endFrame as number | undefined
        }),
        {
          detail: args.detail as "full" | "summary" | undefined,
          trackIndexes: args.trackIndexes as number[] | undefined
        }
      )
  );

  tools.read(
    "inspect_timeline",
    "Renders the composited picture at timeline frames and returns it as images: the way to check framing, text "
      + `placement and overlays after an edit. Up to ${maxInspectedFrames} frames per call.`,
    {
      frames: z.array(frame).min(1).max(maxInspectedFrames),
      maxDimension: z.number().int().min(32).max(1920).optional().describe("Longest side in pixels (default 768).")
    },
    async (args) => {
      const maxDimension = (args.maxDimension as number | undefined) ?? 768;
      const images: ImageBlock[] = [];
      const warnings = new Set<string>();
      for (const requested of args.frames as number[]) {
        const rendered = await session.renderPreviewFrame({ frame: requested });
        const image = rendered.image as { base64: string; warnings?: string[] };
        for (const warning of image.warnings ?? []) warnings.add(warning);
        images.push(await scaledImage(image, maxDimension));
      }
      return new ToolOutput(
        {
          frames: args.frames,
          images: `${images.length} attached, in order`,
          // A clip missing from the picture because it could not be drawn, not because of the edit.
          ...(warnings.size > 0 ? { warnings: [...warnings] } : {})
        },
        images
      );
    }
  );

  tools.edit(
    "set_project_settings",
    "Sets the project frame rate, canvas size and background colour.",
    {
      fps: z.number().int().positive().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      backgroundColor: hexColor.optional()
    },
    (args) => session.setProjectSettings(args)
  );

  tools.edit(
    "change_speed",
    "Plays the whole edit faster or slower, with the pitch of voices kept: factor 1.1 is 10% faster. Clips, "
      + "captions, fades and keyframes are rescaled together, so cuts and captions stay in step and no removed "
      + "footage comes back. Music already on the timeline is sped up too: lay it after this call, or give its clip "
      + "speed 1 again with set_clip_properties.",
    { factor: z.number().min(0.25).max(4) },
    (args) => session.changeSpeed(args)
  );

  tools.edit(
    "export_project",
    "Exports the project. Mode 'video' renders the timeline to a video file and returns when it is finished; "
      + "'xml' and 'fcpxml' write an interchange file for other editors; 'mapleflow' saves a copy of the project. "
      + "Without a mode it follows the outputPath extension. Without an outputPath, or with only a file name, the "
      + "export goes to the output folder of the applied preset, otherwise to the user's Videos folder.",
    {
      mode: z.enum(["video", "xml", "fcpxml", "mapleflow"]).optional(),
      outputPath: z.string().optional(),
      overwrite: z.boolean().optional()
    },
    (args) => session.exportProject(args)
  );

  tools.edit("undo", "Undoes the most recent edit made through these tools in this session.", {}, () => session.undo());
}

async function scaledImage(image: { base64: string }, maxDimension: number): Promise<ImageBlock> {
  const data = await sharp(Buffer.from(image.base64, "base64"))
    .resize({ width: maxDimension, height: maxDimension, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
  return { type: "image", data: data.toString("base64"), mimeType: "image/jpeg" };
}
