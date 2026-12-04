import * as z from "zod/v4";

export const frame = z.number().int().min(0);
export const frameCount = z.number().int().min(1);
/** `#RRGGBB`. The editor validates the value, so the schema does not repeat the pattern on every field. */
export const hexColor = z.string();

/** Where a clip sits on the canvas. */
export const placement = z
  .object({
    centerX: z.number().optional(),
    centerY: z.number().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    rotation: z.number().optional()
  })
  .describe("Canvas fractions: centre 0.5/0.5, size 1 = full frame. Rotation in degrees.");

export const transform = placement.extend({
  flipHorizontal: z.boolean().optional(),
  flipVertical: z.boolean().optional()
});

export const crop = z
  .object({
    left: z.number().min(0).max(1).optional(),
    top: z.number().min(0).max(1).optional(),
    right: z.number().min(0).max(1).optional(),
    bottom: z.number().min(0).max(1).optional()
  })
  .describe("Fraction trimmed from each edge of the source picture.");

/** Text appearance accepted wherever text is created or restyled. */
export const textStyle = {
  fontName: z.string().optional(),
  fontSize: z.number().positive().optional(),
  color: hexColor.optional(),
  alignment: z.enum(["left", "center", "right"]).optional(),
  box: z
    .union([
      z.literal(false),
      z.object({
        color: hexColor.optional(),
        opacity: z.number().min(0).max(1).optional(),
        paddingX: z.number().min(0).optional(),
        paddingY: z.number().min(0).optional(),
        radius: z.number().min(0).optional()
      })
    ])
    .optional()
    .describe("Solid box behind the text, hugging it; padding and corner radius in pixels. false removes it."),
  shadow: z.boolean().optional().describe("Soft drop shadow, on by default."),
  outline: z.union([z.literal(false), hexColor]).optional().describe("Thin outline colour, or false for none.")
};

/** Picks a named text style from a saved preset; explicit fields still win. */
export const presetStyle = {
  preset: z.string().optional().describe("Preset id whose text style to use."),
  style: z.string().optional().describe("Name of the text style inside that preset, e.g. 'title'.")
};

/** How tight a dead-air cut should be; accepted by detect_silence and stored in presets. */
export const silenceSettings = {
  thresholdDb: z
    .union([z.number().max(0), z.literal("auto")])
    .optional()
    .describe("Quieter than this is silence (default -35); 'auto' measures the recording."),
  minSilenceSeconds: z.number().positive().optional().describe("Shorter pauses are left alone (default 0.6)."),
  paddingSeconds: z.number().min(0).optional().describe("Silence left on each side of a cut (default 0.12)."),
  keepAfterSpeechSeconds: z.number().min(0).optional().describe("Padding after speech, if different."),
  keepBeforeSpeechSeconds: z.number().min(0).optional().describe("Padding before speech, if different."),
  minSoundSeconds: z.number().min(0).optional().describe("Shorter sounds between two pauses are cut too (default 0)."),
  trimEdges: z.boolean().optional().describe("False keeps silence at the very start and end.")
};
