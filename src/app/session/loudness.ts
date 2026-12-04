import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ToolError } from "../../core/errors.js";
import { removeTempDirectory } from "../../core/files.js";
import { allClips, findClip } from "../../core/tracks.js";
import { renderAudioSelectionWav } from "../../media/ffmpeg/audio.js";
import { measureLoudness, type Loudness } from "../../media/loudness.js";
import { stringArray } from "./args.js";
import type { SessionContext } from "./context.js";

const maxMeasuredClips = 80;

/**
 * How loud each clip plays, with its volume, fades and speed applied: what a
 * listener hears, so the reading can be compared between clips and checked
 * again after a change.
 */
export async function measureClipLoudness(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const clipIds = stringArray(args.clipIds, "clipIds");
  if (clipIds.length === 0) throw new ToolError("Missing or empty 'clipIds' array");
  if (clipIds.length > maxMeasuredClips) throw new ToolError(`Measure at most ${maxMeasuredClips} clips per call.`);
  const timeline = ctx.timeline;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-loudness-"));
  try {
    const rows: Array<[string, number | null, number | null]> = [];
    for (const [index, clipId] of clipIds.entries()) {
      const location = findClip(timeline, clipId);
      if (!location) throw new ToolError(`Clip not found: ${clipId}`);
      const clip = timeline.tracks[location.trackIndex].clips[location.clipIndex];
      // A picture is heard through the sound linked to it.
      const audioIds = clip.mediaType === "audio"
        ? [clip.id]
        : allClips(timeline)
          .filter((other) => other.clip.mediaType === "audio" && clip.linkGroupId && other.clip.linkGroupId === clip.linkGroupId)
          .map((other) => other.clip.id);
      let measured: Loudness = {};
      if (audioIds.length > 0) {
        const wavPath = path.join(directory, `${index}.wav`);
        try {
          await renderAudioSelectionWav(
            timeline,
            ctx.manifest,
            (entry) => ctx.resolveMediaPath(entry.source),
            audioIds,
            wavPath,
            { sampleRate: 48_000, channelLayout: "stereo" }
          );
          measured = await measureLoudness(wavPath);
        } catch (error) {
          // A muted track or a file without sound plays nothing: that is the reading.
          if (!(error instanceof Error && /no audible timeline clips/.test(error.message))) throw error;
        }
      }
      rows.push([clip.id, measured.loudnessLufs ?? null, measured.peakDb ?? null]);
    }
    return { columns: ["clipId", "loudnessLufs", "peakDb"], clips: rows };
  } finally {
    await removeTempDirectory(directory);
  }
}
