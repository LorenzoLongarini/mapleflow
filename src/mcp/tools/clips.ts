import * as z from "zod/v4";
import { crop, frame, frameCount, placement, textStyle, transform } from "../schemas.js";
import type { Toolkit } from "../toolkit.js";

const clipIds = z.array(z.string()).min(1);

export function registerClipTools(tools: Toolkit): void {
  const { session } = tools;

  tools.edit(
    "add_clips",
    "Places media on the timeline. A video with audio also places its linked audio clip. Omit trackIndex on every "
      + "entry to use the first track of that kind with the range free; when none has room a new track is created "
      + "(audio below the others, picture on top) and listed in createdTrackIds. With a trackIndex the call fails if "
      + "the range is occupied, unless overwrite is set.",
    {
      entries: z
        .array(
          z.object({
            mediaRef: z.string(),
            startFrame: frame,
            durationFrames: frameCount,
            trackIndex: z.number().int().min(0).optional(),
            trimStartFrame: frame.optional().describe("Frames skipped at the start of the source."),
            trimEndFrame: frame.optional(),
            includeLinkedAudio: z.boolean().optional(),
            overwrite: z.boolean().optional(),
            transform: placement.optional()
          })
        )
        .min(1)
    },
    (args) => session.addClips(args)
  );

  tools.edit(
    "insert_clips",
    "Inserts media at a frame, one after another, pushing later clips right. durationFrames defaults to the whole asset.",
    {
      trackIndex: z.number().int().min(0),
      atFrame: frame,
      entries: z
        .array(
          z.object({
            mediaRef: z.string(),
            durationFrames: frameCount.optional(),
            trimStartFrame: frame.optional(),
            trimEndFrame: frame.optional()
          })
        )
        .min(1)
    },
    (args) => session.insertClips(args)
  );

  tools.edit(
    "move_clips",
    "Moves clips to another frame and/or track. Linked audio and grouped clips follow.",
    {
      moves: z
        .array(z.object({ clipId: z.string(), toFrame: frame.optional(), toTrack: z.number().int().min(0).optional() }))
        .min(1)
    },
    (args) => session.moveClips(args)
  );

  tools.edit(
    "remove_clips",
    "Deletes clips and whatever is linked to them, leaving a gap. Use ripple_delete_ranges to close the gap.",
    { clipIds },
    (args) => session.removeClips(args)
  );

  tools.edit(
    "split_clips",
    "Cuts clips in two. Pass explicit clip/frame pairs, or a track and the frames to cut it at.",
    {
      splits: z.array(z.object({ clipId: z.string(), atFrame: frame })).optional(),
      trackIndex: z.number().int().min(0).optional(),
      frames: z.array(frame).optional()
    },
    (args) => session.splitClips(args)
  );

  tools.edit(
    "ripple_delete_ranges",
    "Removes ranges and closes the gaps, cutting linked audio with its video. Clips on other tracks follow "
      + "without being cut: they move earlier, and one wholly inside a removed range is removed. With trackIndex "
      + "the ranges are timeline frames. With clipId they may be seconds of that clip's source (units 'seconds'), "
      + "which is how detect_silence and get_transcript report time.",
    {
      ranges: z.array(z.tuple([z.number(), z.number()])).min(1).describe("[start, end] pairs."),
      trackIndex: z.number().int().min(0).optional(),
      clipId: z.string().optional(),
      units: z.enum(["frames", "seconds"]).optional(),
      otherTracks: z.enum(["follow", "keep"]).optional().describe("'keep' leaves every other track untouched.")
    },
    (args) => session.rippleDeleteRanges(args)
  );

  tools.edit("remove_tracks", "Deletes whole tracks with their clips.", { trackIndexes: z.array(z.number().int().min(0)).min(1) }, (args) =>
    session.removeTracks(args)
  );

  tools.edit(
    "group_clips",
    "Groups clips so they move, trim and delete as one.",
    { clipIds: z.array(z.string()).min(2) },
    (args) => session.groupClips(args)
  );

  tools.edit("ungroup_clips", "Dissolves the groups the given clips belong to.", { clipIds }, (args) =>
    session.ungroupClips(args)
  );

  tools.edit(
    "set_clip_properties",
    "Changes properties of one or more clips; only the fields you pass change. Duration, trims and speed also apply "
      + "to linked audio. Speed leaves the clip where it is and as long as it is, so a faster clip shows more of its "
      + "source; to play a finished edit faster use change_speed. Setting volume or opacity replaces their keyframes.",
    {
      clipIds,
      durationFrames: frameCount.optional(),
      trimStartFrame: frame.optional(),
      trimEndFrame: frame.optional(),
      speed: z.number().positive().optional(),
      volume: z.number().min(0).max(8).optional().describe("Linear gain: 1 is unchanged, 2 is +6 dB, 4 is +12 dB."),
      opacity: z.number().min(0).max(1).optional(),
      fadeInFrames: frame.optional(),
      fadeOutFrames: frame.optional(),
      fadeInInterpolation: z.enum(["linear", "smooth"]).optional(),
      fadeOutInterpolation: z.enum(["linear", "smooth"]).optional(),
      transform: transform.optional(),
      crop: crop.optional(),
      content: z.string().optional().describe("New text, for text clips."),
      ...textStyle
    },
    (args) => session.setClipProperties(args)
  );

  tools.edit(
    "set_keyframes",
    "Replaces the keyframes of one animatable property; an empty list removes the animation. Frames count from "
      + "the start of the clip. Rows are [frame, value] for volume (dB offset, 0 = unchanged), opacity and rotation; [frame, x, y] for position and scale; "
      + "[frame, top, right, bottom, left] for crop. An optional last item sets the interpolation ('linear' or 'smooth').",
    {
      clipId: z.string(),
      property: z.enum(["volume", "opacity", "rotation", "position", "scale", "crop"]),
      keyframes: z.array(z.array(z.union([z.number(), z.string()])))
    },
    (args) => session.setKeyframes(args)
  );

  tools.edit(
    "apply_effect",
    "Adds or updates an effect on clips. The renderer supports type 'blur' with params {radius} (pixels).",
    {
      clipIds,
      type: z.string(),
      params: z.record(z.string(), z.union([z.number(), z.string()])).optional()
    },
    (args) => session.applyEffect(args)
  );

  tools.edit(
    "apply_color",
    "Sets the colour correction of clips, replacing the previous one.",
    {
      clipIds,
      brightness: z.number().min(-1).max(1).optional().describe("0 is unchanged."),
      contrast: z.number().min(0).max(3).optional().describe("1 is unchanged."),
      saturation: z.number().min(0).max(3).optional().describe("1 is unchanged, 0 is greyscale.")
    },
    (args) => session.applyColor(args)
  );
}
