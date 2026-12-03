import * as z from "zod/v4";
import { formatMedia, formatMediaEntry } from "../format.js";
import { ToolOutput, type ImageBlock, type Toolkit } from "../toolkit.js";

export function registerMediaTools(tools: Toolkit): void {
  const { session } = tools;

  tools.read(
    "get_media",
    "The media library: every asset that can be placed on the timeline, plus folders. Narrow a large library by "
      + "type, folder or a name fragment.",
    {
      type: z.enum(["video", "audio", "image", "text", "lottie"]).optional(),
      folderId: z.string().optional(),
      query: z.string().optional().describe("Case-insensitive part of the asset name.")
    },
    (args) => formatMedia(session.getMedia(), args)
  );

  tools.read(
    "inspect_media",
    "Looks at a media file: sampled frames and the audio waveform come back as images, with the file's metadata. "
      + "Every frame is a separate image, so window the sampling and keep maxFrames small.",
    {
      mediaRef: z.string(),
      startSeconds: z.number().min(0).optional(),
      endSeconds: z.number().positive().optional(),
      maxFrames: z.number().int().min(1).max(12).optional().describe("Default 4."),
      maxDimension: z.number().int().min(32).max(1920).optional().describe("Longest side in pixels (default 512)."),
      includeVisual: z.boolean().optional(),
      includeWaveform: z.boolean().optional()
    },
    async (args) => inspectedMedia(await session.inspectMedia({ maxFrames: 4, ...args }))
  );

  tools.edit(
    "import_media",
    "Adds a file to the media library. Use source.path for a file on this computer.",
    {
      source: z.object({
        path: z.string().optional(),
        url: z.string().optional(),
        bytes: z.string().optional().describe("Base64 content; needs mimeType."),
        mimeType: z.string().optional()
      }),
      name: z.string().optional(),
      folderId: z.string().optional()
    },
    (args) => session.importMedia(args)
  );

  tools.edit(
    "relink_media",
    "Points an existing asset at a different file of the same kind, keeping every clip that uses it.",
    { mediaRef: z.string(), path: z.string(), name: z.string().optional() },
    (args) => session.relinkMedia(args)
  );

  tools.edit("rename_media", "Renames an asset.", { mediaRef: z.string(), name: z.string() }, (args) =>
    session.renameMedia(args)
  );

  tools.edit(
    "delete_media",
    "Removes assets from the library together with every clip that uses them.",
    { assetIds: z.array(z.string()).min(1) },
    (args) => session.deleteMedia(args)
  );

  tools.edit(
    "create_folder",
    "Creates a folder in the media library.",
    { name: z.string(), parentFolderId: z.string().optional() },
    (args) => session.createFolder(args)
  );

  tools.edit("rename_folder", "Renames a media folder.", { folderId: z.string(), name: z.string() }, (args) =>
    session.renameFolder(args)
  );

  tools.edit(
    "move_to_folder",
    "Moves assets into a folder; omit folderId to move them back to the top level.",
    { assetIds: z.array(z.string()).min(1), folderId: z.string().optional() },
    (args) => session.moveToFolder(args)
  );

  tools.edit(
    "delete_folder",
    "Deletes media folders together with the assets inside them.",
    { folderIds: z.array(z.string()).min(1) },
    (args) => session.deleteFolder(args)
  );

  tools.edit(
    "generate_image",
    "Generates an image with Gemini from a prompt and adds it to the media library. Needs a Gemini API key saved "
      + "in the app or in GEMINI_API_KEY.",
    { prompt: z.string() },
    (args) => session.generateImage(args)
  );
}

/** Lifts the sampled frames and the waveform out of the payload into image blocks. */
function inspectedMedia(result: Record<string, unknown>): ToolOutput {
  const images: ImageBlock[] = [];
  const attach = (blob: unknown, fallbackMimeType: string): number | undefined => {
    const entry = blob as { base64?: unknown; mediaType?: unknown } | null | undefined;
    if (!entry || typeof entry.base64 !== "string" || entry.base64.length === 0) return undefined;
    images.push({
      type: "image",
      data: entry.base64,
      mimeType: typeof entry.mediaType === "string" ? entry.mediaType : fallbackMimeType
    });
    return images.length;
  };

  const frames = (Array.isArray(result.visual) ? result.visual : [])
    .map((sample) => {
      const image = attach(sample, "image/jpeg");
      return image === undefined ? undefined : { image, seconds: (sample as { timestamp?: number }).timestamp ?? 0 };
    })
    .filter((sample) => sample !== undefined);
  const waveform = attach(result.waveform, "image/png");

  const asset = formatMediaEntry({
    ...(result.asset as Record<string, unknown>),
    resolvedPath: result.resolvedPath,
    status: result.status
  });
  const value: Record<string, unknown> = { asset };
  if (frames.length > 0) value.frames = frames;
  if (waveform !== undefined) value.waveform = { image: waveform };
  return new ToolOutput(value, images);
}
