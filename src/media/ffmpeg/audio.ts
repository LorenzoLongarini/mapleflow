import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeTempDirectory } from "../../core/files.js";
import type { Clip, MediaManifest, MediaManifestEntry, Timeline, Track } from "../../core/types.js";
import { clipEndFrame } from "../../core/timeline.js";
import { inspectMediaFile } from "../ffprobe.js";
import { round, runFfmpeg } from "./run.js";

export async function renderAudioMix(
  timeline: Timeline,
  manifest: MediaManifest,
  resolvePath: (entry: MediaManifestEntry) => string | undefined,
  totalFrames: number,
  dir: string,
  signal?: AbortSignal
): Promise<string | null> {
  const totalDuration = totalFrames / timeline.fps;
  const clips = await audibleClips(timeline, manifest, resolvePath);
  if (clips.length === 0) return null;

  // An MP4 container records the encoder's priming samples, which a raw ADTS
  // stream cannot: copied into the export from ADTS, the mix lands about
  // 23 ms late.
  const outPath = path.join(dir, "audio.m4a");
  const format: MixFormat = { sampleRate: 44_100, channelLayout: "stereo" };
  await mixSources(
    clips.map(({ clip, filePath }) =>
      clipSource(timeline, clip, filePath, format, Math.round((clip.startFrame / timeline.fps) * 1000))
    ),
    { format, durationSeconds: totalDuration, outputArgs: ["-c:a", "aac", "-b:a", "192k"], outputPath: outPath, signal }
  );
  return outPath;
}

/** Render selected timeline audio clips as one timeline-faithful mono WAV for
 * speech recognition. Gaps, overlaps, speed, mute, volume and fades are kept. */
export async function renderAudioSelectionWav(
  timeline: Timeline,
  manifest: MediaManifest,
  resolvePath: (entry: MediaManifestEntry) => string | undefined,
  clipIds: string[],
  outputPath: string,
  options: { sampleRate?: number; channelLayout?: "mono" | "stereo" } = {}
): Promise<{ timelineOffsetSeconds: number; durationSeconds: number; clipIds: string[] }> {
  const sampleRate = Math.max(8_000, Math.min(192_000, Math.round(options.sampleRate ?? 16_000)));
  const channelLayout = options.channelLayout ?? "mono";
  const clips = await audibleClips(timeline, manifest, resolvePath, new Set(clipIds));
  if (clips.length === 0) throw new Error("The selected group contains no audible timeline clips.");
  const firstFrame = Math.min(...clips.map(({ clip }) => clip.startFrame));
  const lastFrame = Math.max(...clips.map(({ clip }) => clipEndFrame(clip)));
  const durationSeconds = Math.max(1 / timeline.fps, (lastFrame - firstFrame) / timeline.fps);
  const format: MixFormat = { sampleRate, channelLayout };
  await mixSources(
    clips.map(({ clip, filePath }) =>
      clipSource(timeline, clip, filePath, format, Math.round(((clip.startFrame - firstFrame) / timeline.fps) * 1000))
    ),
    {
      format,
      durationSeconds,
      postMix: `,aresample=${sampleRate},aformat=channel_layouts=${channelLayout}`,
      outputArgs: ["-c:a", "pcm_s16le"],
      outputPath
    }
  );
  return {
    timelineOffsetSeconds: firstFrame / timeline.fps,
    durationSeconds,
    clipIds: clips.map(({ clip }) => clip.id)
  };
}

/**
 * The audio clips that will actually be heard: on an unmuted track, not tied
 * to a muted or hidden video track, and backed by a file that has an audio
 * stream. A file can lose its audio when an asset is relinked to another
 * take; one such clip used to fail the whole mix.
 */
async function audibleClips(
  timeline: Timeline,
  manifest: MediaManifest,
  resolvePath: (entry: MediaManifestEntry) => string | undefined,
  only?: Set<string>
): Promise<Array<{ clip: Clip; filePath: string }>> {
  const linkedVisualTracks = new Map<string, Track>();
  for (const track of timeline.tracks) {
    if (track.type === "audio") continue;
    for (const clip of track.clips) {
      if (clip.linkGroupId && clip.mediaType !== "audio") linkedVisualTracks.set(clip.linkGroupId, track);
    }
  }

  const hasAudioStream = new Map<string, Promise<boolean>>();
  const clips: Array<{ clip: Clip; filePath: string }> = [];
  for (const track of timeline.tracks) {
    if (track.muted) continue;
    for (const clip of track.clips) {
      if (clip.mediaType !== "audio" || (only && !only.has(clip.id))) continue;
      const visualTrack = clip.linkGroupId ? linkedVisualTracks.get(clip.linkGroupId) : undefined;
      if (visualTrack?.muted || visualTrack?.hidden) continue;
      const asset = manifest.entries.find((entry) => entry.id === clip.mediaRef);
      const filePath = asset ? resolvePath(asset) : undefined;
      if (!filePath) continue;
      let audible = hasAudioStream.get(filePath);
      if (!audible) {
        // Probed as a video so the answer reflects the streams in the file.
        // An unreadable file is left in: FFmpeg then names the real problem.
        audible = inspectMediaFile(filePath, "video").then((metadata) => metadata.hasAudio !== false);
        hasAudioStream.set(filePath, audible);
      }
      if (await audible) clips.push({ clip, filePath });
    }
  }
  return clips;
}

/**
 * Extract a media file's audio to a deterministic PCM WAV for a local audio
 * model. With a window and speed it yields exactly what one clip plays.
 */
export async function extractAudioWav(
  inputPath: string,
  outputPath: string,
  options: { sampleRate?: number; channels?: 1 | 2; startSeconds?: number; durationSeconds?: number; speed?: number } = {}
): Promise<void> {
  const sampleRate = Math.max(8_000, Math.min(192_000, Math.round(options.sampleRate ?? 48_000)));
  const channels = options.channels ?? 1;
  const speed = Math.max(options.speed ?? 1, 0.0001);
  await runFfmpeg([
    "-y",
    ...(options.startSeconds ? ["-ss", String(options.startSeconds)] : []),
    ...(options.durationSeconds !== undefined ? ["-t", String(options.durationSeconds)] : []),
    "-i", inputPath,
    "-vn",
    "-sn",
    "-dn",
    ...(audioTempoFilters(speed).length > 0 ? ["-af", audioTempoFilters(speed).join(",")] : []),
    "-ar", String(sampleRate),
    "-ac", String(channels),
    "-c:a", "pcm_s16le",
    outputPath
  ], { timeoutMs: 10 * 60_000 });
}

/**
 * Keep a processed audio render locked to its original timeline span. The
 * DeepFilterNet `-D` mode removes look-ahead at the beginning, which can leave
 * a short tail deficit. Padding/cutting restores the exact edit duration
 * without reintroducing a start offset.
 */
export async function alignAudioWavDuration(
  inputPath: string,
  outputPath: string,
  durationSeconds: number,
  options: { sampleRate?: number; channels?: 1 | 2 } = {}
): Promise<void> {
  const sampleRate = Math.max(8_000, Math.min(192_000, Math.round(options.sampleRate ?? 48_000)));
  const channels = options.channels ?? 1;
  const targetDuration = Math.max(1 / sampleRate, durationSeconds);
  await runFfmpeg([
    "-y",
    "-i", inputPath,
    "-vn",
    "-sn",
    "-dn",
    "-af", `apad,atrim=0:${round(targetDuration)}`,
    "-ar", String(sampleRate),
    "-ac", String(channels),
    "-c:a", "pcm_s16le",
    outputPath
  ], { timeoutMs: 10 * 60_000 });
}

interface MixFormat {
  sampleRate: number;
  channelLayout: "mono" | "stereo";
}

/** One input of a mix, positioned on the mix's own clock. */
interface MixSource {
  inputArgs: string[];
  /** Filters applied before the source is delayed into place. */
  filters: string[];
  startMs: number;
  endMs: number;
}

interface MixOptions {
  format: MixFormat;
  durationSeconds: number;
  /** Filter chain appended after the mix, starting with a comma. */
  postMix?: string;
  outputArgs: string[];
  outputPath: string;
  signal?: AbortSignal;
}

/**
 * Windows rejects a command line longer than 32,767 characters, and every
 * source adds an input plus a filter chain: a timeline cut into a couple of
 * hundred pieces cannot be mixed by a single FFmpeg process. Bigger mixes are
 * rendered in groups first.
 */
const maxSourcesPerMix = 32;

function clipSource(timeline: Timeline, clip: Clip, filePath: string, format: MixFormat, startMs: number): MixSource {
  const speed = Math.max(clip.speed, 0.0001);
  const duration = clip.durationFrames / timeline.fps;
  const fadeIn = Math.min(duration, Math.max(0, clip.fadeInFrames / timeline.fps));
  const fadeOut = Math.min(duration, Math.max(0, clip.fadeOutFrames / timeline.fps));
  return {
    inputArgs: [
      "-ss", String(clip.trimStartFrame / timeline.fps),
      "-t", String((clip.durationFrames * speed) / timeline.fps),
      "-i", filePath
    ],
    filters: [
      `aformat=sample_rates=${format.sampleRate}:channel_layouts=${format.channelLayout}`,
      ...audioTempoFilters(speed),
      `atrim=0:${round(duration)}`,
      "asetpts=PTS-STARTPTS",
      volumeFilter(clip, timeline.fps),
      ...(fadeIn > 0 ? [`afade=t=in:st=0:d=${round(fadeIn)}`] : []),
      ...(fadeOut > 0 ? [`afade=t=out:st=${round(Math.max(0, duration - fadeOut))}:d=${round(fadeOut)}`] : [])
    ],
    startMs,
    endMs: startMs + Math.ceil(duration * 1000)
  };
}

/**
 * Clip gain, including volume keyframes. Keyframes hold decibel offsets on top
 * of the clip volume and are interpolated the same way the preview does, as an
 * FFmpeg expression of the time since the clip started.
 */
export function volumeFilter(clip: Clip, fps: number): string {
  const base = round(clip.volume ?? 1);
  const keyframes = clip.volumeTrack?.keyframes ?? [];
  if (keyframes.length === 0) return `volume=${base}:precision=double`;

  const seconds = (frame: number) => round(frame / fps);
  let decibels = String(round(keyframes[keyframes.length - 1].value));
  for (let index = keyframes.length - 2; index >= 0; index -= 1) {
    const from = keyframes[index];
    const to = keyframes[index + 1];
    const progress = `(t-${seconds(from.frame)})/${Math.max(seconds(to.frame) - seconds(from.frame), 0.001)}`;
    const eased = from.interpolationOut === "smooth" ? `(${progress})*(${progress})*(3-2*(${progress}))` : progress;
    const between = from.interpolationOut === "hold"
      ? String(round(from.value))
      : `${round(from.value)}+(${round(to.value - from.value)})*(${eased})`;
    decibels = `if(lt(t,${seconds(to.frame)}),${between},${decibels})`;
  }
  decibels = `if(lt(t,${seconds(keyframes[0].frame)}),${round(keyframes[0].value)},${decibels})`;
  // Quoted so the commas inside the expression are not read as filter separators.
  return `volume='${base}*pow(10,(${decibels})/20)':eval=frame:precision=double`;
}

/** Mix the sources over a silent bed of the requested length. */
async function mixSources(sources: MixSource[], options: MixOptions): Promise<void> {
  if (sources.length <= maxSourcesPerMix) {
    await runMix(sources, options);
    return;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-mix-"));
  try {
    const ordered = [...sources].sort((a, b) => a.startMs - b.startMs);
    const groups: MixSource[] = [];
    for (let index = 0; index < ordered.length; index += maxSourcesPerMix) {
      const group = ordered.slice(index, index + maxSourcesPerMix);
      const startMs = Math.min(...group.map((source) => source.startMs));
      const endMs = Math.max(...group.map((source) => source.endMs));
      const groupPath = path.join(dir, `group-${groups.length}.wav`);
      // Float samples keep the intermediate lossless: nothing clips or is
      // re-quantised before the final encode.
      await runMix(
        group.map((source) => ({ ...source, startMs: source.startMs - startMs, endMs: source.endMs - startMs })),
        {
          format: options.format,
          durationSeconds: (endMs - startMs) / 1000 + 0.01,
          outputArgs: ["-c:a", "pcm_f32le", "-rf64", "auto"],
          outputPath: groupPath,
          signal: options.signal
        }
      );
      groups.push({
        inputArgs: ["-i", groupPath],
        filters: [`aformat=sample_rates=${options.format.sampleRate}:channel_layouts=${options.format.channelLayout}`],
        startMs,
        endMs
      });
    }
    await mixSources(groups, options);
  } finally {
    await removeTempDirectory(dir);
  }
}

async function runMix(sources: MixSource[], options: MixOptions): Promise<void> {
  const { format, durationSeconds } = options;
  const args: string[] = [
    "-y",
    "-t", String(durationSeconds), "-f", "lavfi", "-i", `anullsrc=r=${format.sampleRate}:cl=${format.channelLayout}`,
    ...sources.flatMap((source) => source.inputArgs)
  ];
  const filters = sources.map((source, index) =>
    `[${index + 1}:a]${[...source.filters, `adelay=${source.startMs}|${source.startMs}`].join(",")}[mix${index}]`
  );
  const mixInputs = ["[0:a]", ...sources.map((_, index) => `[mix${index}]`)].join("");
  // normalize=0: amix would otherwise rescale every input by the active input
  // count, exporting audio noticeably quieter than the preview.
  filters.push(`${mixInputs}amix=inputs=${sources.length + 1}:duration=first:normalize=0${options.postMix ?? ""}[mixed]`);
  args.push(
    "-filter_complex", filters.join(";"),
    "-map", "[mixed]",
    "-t", String(durationSeconds),
    ...options.outputArgs,
    options.outputPath
  );
  await runFfmpeg(args, { timeoutMs: Math.round(Math.max(120_000, durationSeconds * 20_000)), signal: options.signal });
}

/**
 * Time-stretching for a clip that plays faster or slower. At normal speed
 * there is nothing to stretch, and the filter is left out on purpose: even at
 * a tempo of exactly 1 it swallows about 23 ms from the start of its input,
 * which moved every clip's audio early.
 */
function audioTempoFilters(speed: number): string[] {
  if (Math.abs(speed - 1) < 0.0001) return [];
  const filters: string[] = [];
  let remaining = speed;
  while (remaining > 2) {
    filters.push("atempo=2");
    remaining /= 2;
  }
  while (remaining < 0.5) {
    filters.push("atempo=0.5");
    remaining /= 0.5;
  }
  filters.push(`atempo=${round(remaining)}`);
  return filters;
}
