import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ffmpegBinary } from "./binaries.js";

const execFileAsync = promisify(execFile);

/**
 * How pauses are found and how much of each is cut. Every value is the user's
 * taste - how tight a cut should feel - so each can be set per call and stored
 * in a preset.
 */
export interface SilenceSettings {
  /**
   * Audio quieter than this counts as silence, in dBFS. "auto" measures the
   * file and places the threshold between its background noise and its speech.
   */
  thresholdDb?: number | "auto";
  /** Shorter pauses are ordinary speech rhythm and are left alone. */
  minSilenceSeconds?: number;
  /** Silence kept on both sides of a pause, unless a side is set on its own. */
  paddingSeconds?: number;
  /** Silence kept after the speaker stops. */
  keepAfterSpeechSeconds?: number;
  /** Silence kept before the speaker starts again. */
  keepBeforeSpeechSeconds?: number;
  /** A sound shorter than this between two pauses (a click, a breath) is cut with them. */
  minSoundSeconds?: number;
  /** False leaves the silence at the very start and end untouched. */
  trimEdges?: boolean;
}

export interface SilenceOptions extends SilenceSettings {
  /** Analyse only this window of the file. */
  startSeconds?: number;
  durationSeconds?: number;
}

export interface SilenceRange {
  start: number;
  end: number;
}

export interface SilenceResult {
  /** Ranges to remove, in seconds of the source file. */
  ranges: SilenceRange[];
  /** The threshold that was applied, measured or given. */
  thresholdDb: number;
  /** Set when "auto" could not tell noise from speech and fell back to the default. */
  note?: string;
}

export const silenceDefaults = {
  thresholdDb: -35,
  minSilenceSeconds: 0.6,
  paddingSeconds: 0.12,
  minSoundSeconds: 0,
  trimEdges: true
} as const;

/**
 * Finds pauses with FFmpeg's `silencedetect`. Doing this in the editor means
 * an assistant gets a handful of ranges instead of reading a whole transcript
 * to work out where nobody is speaking.
 */
export async function detectSilence(filePath: string, options: SilenceOptions = {}): Promise<SilenceResult> {
  const windowStart = Math.max(0, options.startSeconds ?? 0);
  const minSilence = Math.max(0.05, options.minSilenceSeconds ?? silenceDefaults.minSilenceSeconds);
  const window = ["-hide_banner", "-nostats"];
  if (windowStart > 0) window.push("-ss", String(windowStart));
  if (options.durationSeconds !== undefined) window.push("-t", String(options.durationSeconds));
  window.push("-i", filePath, "-vn");

  let thresholdDb: number;
  let note: string | undefined;
  if (options.thresholdDb === "auto") {
    const measured = autoThreshold(await measureLevels(window));
    thresholdDb = measured.thresholdDb;
    note = measured.note;
  } else {
    thresholdDb = options.thresholdDb ?? silenceDefaults.thresholdDb;
  }

  const log = await runAnalysis(
    [...window, "-af", `silencedetect=noise=${thresholdDb}dB:d=${minSilence}`, "-f", "null", "-"],
    "stderr"
  );
  const ranges = refineSilence(parseSilenceLog(log, options.durationSeconds), {
    ...options,
    windowSeconds: options.durationSeconds
  }).map((range) => ({ start: round(windowStart + range.start), end: round(windowStart + range.end) }));
  return { ranges, thresholdDb, ...(note ? { note } : {}) };
}

/**
 * Turns `silencedetect` log lines into the pauses it found, in seconds from
 * the start of the analysed window and before any padding.
 */
export function parseSilenceLog(log: string, windowSeconds?: number): SilenceRange[] {
  const ranges: SilenceRange[] = [];
  let openStart: number | undefined;
  for (const line of log.split(/\r?\n/)) {
    const start = line.match(/silence_start:\s*(-?[\d.]+)/);
    if (start) {
      openStart = Math.max(0, Number(start[1]));
      continue;
    }
    const end = line.match(/silence_end:\s*(-?[\d.]+)/);
    if (end && openStart !== undefined) {
      ranges.push({ start: openStart, end: Number(end[1]) });
      openStart = undefined;
    }
  }
  // A file that ends in silence never logs a matching silence_end.
  if (openStart !== undefined && windowSeconds !== undefined && windowSeconds > openStart) {
    ranges.push({ start: openStart, end: windowSeconds });
  }
  return ranges;
}

/**
 * Applies the user's cutting taste to raw pauses: joins pauses separated only
 * by a blip, sets aside or trims the silence at the edges, and leaves the
 * requested breathing room around speech.
 */
export function refineSilence(
  pauses: SilenceRange[],
  settings: SilenceSettings & { windowSeconds?: number } = {}
): SilenceRange[] {
  const padding = Math.max(0, settings.paddingSeconds ?? silenceDefaults.paddingSeconds);
  const keepAfterSpeech = Math.max(0, settings.keepAfterSpeechSeconds ?? padding);
  const keepBeforeSpeech = Math.max(0, settings.keepBeforeSpeechSeconds ?? padding);
  const minSound = Math.max(0, settings.minSoundSeconds ?? silenceDefaults.minSoundSeconds);
  const trimEdges = settings.trimEdges ?? silenceDefaults.trimEdges;
  // silencedetect reports times a few milliseconds off the true edges.
  const edgeTolerance = 0.02;

  const joined: SilenceRange[] = [];
  for (const pause of [...pauses].sort((left, right) => left.start - right.start)) {
    const previous = joined[joined.length - 1];
    if (previous && pause.start - previous.end < minSound) previous.end = Math.max(previous.end, pause.end);
    else joined.push({ ...pause });
  }

  const cuts: SilenceRange[] = [];
  for (const pause of joined) {
    // No speech comes before a leading pause or after a trailing one, so
    // there is nothing on that side to leave breathing room for.
    const leading = pause.start <= edgeTolerance;
    const trailing = settings.windowSeconds !== undefined && pause.end >= settings.windowSeconds - edgeTolerance;
    if ((leading || trailing) && !trimEdges) continue;
    const start = leading ? 0 : pause.start + keepAfterSpeech;
    const end = trailing ? pause.end : pause.end - keepBeforeSpeech;
    if (end - start > 0.05) cuts.push({ start, end });
  }
  return cuts;
}

/**
 * Chooses a threshold from the loudness of short slices of the file. Speech
 * recordings have two populations of slices - room noise and voice - and the
 * threshold belongs a third of the way up from the quiet one. Without a clear
 * gap between them there is no pause to find, and guessing would cut speech.
 */
export function autoThreshold(levels: number[]): { thresholdDb: number; note?: string } {
  const finite = levels.filter((level) => Number.isFinite(level)).sort((left, right) => left - right);
  const fallback = (reason: string) => ({
    thresholdDb: silenceDefaults.thresholdDb,
    note: `${reason}; used the default threshold of ${silenceDefaults.thresholdDb} dB.`
  });
  if (finite.length < 20) return fallback("The audio is too short to measure");
  const percentile = (fraction: number) => finite[Math.min(finite.length - 1, Math.floor(finite.length * fraction))];
  const noise = percentile(0.1);
  const speech = percentile(0.9);
  if (speech - noise < 15) return fallback("No clear difference between background noise and speech was found");
  const placed = noise + (speech - noise) * 0.3;
  return { thresholdDb: Math.round(Math.max(-60, Math.min(-15, Math.max(noise + 6, Math.min(speech - 12, placed))))) };
}

/** Peak level, in dBFS, of each 50 ms slice of the window. */
async function measureLevels(window: string[]): Promise<number[]> {
  const output = await runAnalysis(
    [
      ...window,
      "-af",
      "aresample=16000,aformat=channel_layouts=mono,asetnsamples=n=800:p=0,astats=metadata=1:reset=1,"
        + "ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-",
      "-f", "null", "-"
    ],
    "stdout"
  );
  const levels: number[] = [];
  for (const match of output.matchAll(/Peak_level=(-?inf|-?[\d.]+)/g)) {
    // Digital silence has no level; it counts as the quietest slice there is.
    levels.push(match[1].endsWith("inf") ? -120 : Number(match[1]));
  }
  return levels;
}

async function runAnalysis(args: string[], stream: "stdout" | "stderr"): Promise<string> {
  try {
    const result = await execFileAsync(ffmpegBinary(), args, { maxBuffer: 256 * 1024 * 1024, windowsHide: true });
    return result[stream];
  } catch (error) {
    const detail = error instanceof Error ? error.message.split("\n").slice(-3).join(" ") : String(error);
    throw new Error(`Silence detection failed: ${detail}`);
  }
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
