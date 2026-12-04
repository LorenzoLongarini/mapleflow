import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ffmpegBinary } from "./binaries.js";

const execFileAsync = promisify(execFile);

export interface Loudness {
  /** Integrated loudness (EBU R128). Absent when there is too little sound to measure. */
  loudnessLufs?: number;
  /** Highest sample peak, in dBFS. */
  peakDb?: number;
}

export async function measureLoudness(filePath: string): Promise<Loudness> {
  // framelog=verbose keeps the ten-times-a-second readings out of the log: only the summary is read.
  const { stderr } = await execFileAsync(
    ffmpegBinary(),
    ["-hide_banner", "-nostats", "-i", filePath, "-af", "ebur128=peak=sample:framelog=verbose", "-f", "null", "-"],
    { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
  );
  return parseLoudness(stderr);
}

export function parseLoudness(log: string): Loudness {
  const summary = log.slice(Math.max(0, log.lastIndexOf("Summary:")));
  const reading = (pattern: RegExp): number | undefined => {
    const value = Number(pattern.exec(summary)?.[1]);
    return Number.isFinite(value) ? value : undefined;
  };
  const loudnessLufs = reading(/\bI:\s+(-?[\d.]+) LUFS/);
  const peakDb = reading(/\bPeak:\s+(-?[\d.]+) dBFS/);
  return {
    // The meter reports -70 for silence and for sound shorter than its 0.4 s window.
    ...(loudnessLufs !== undefined && loudnessLufs > -69 ? { loudnessLufs } : {}),
    ...(peakDb !== undefined ? { peakDb } : {})
  };
}
