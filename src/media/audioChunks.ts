import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ffmpegBinary } from "./binaries.js";

const execFileAsync = promisify(execFile);

export interface AudioChunk {
  /** 16 kHz mono PCM WAV. */
  data: Buffer;
  /** Where this chunk starts, in seconds from the start of the extracted audio. */
  offsetSeconds: number;
}

/**
 * Extracts the audio of a media file as short speech-ready WAV chunks. Short
 * chunks keep transcription progress observable and stop a long timeline from
 * looking frozen while the local model works.
 */
export async function extractAudioChunks(
  filePath: string,
  options: { startSeconds?: number; durationSeconds?: number } = {},
  chunkSeconds = 30
): Promise<AudioChunk[]> {
  const segmentSeconds = Math.max(5, chunkSeconds);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-transcribe-"));
  try {
    const args = [
      "-y",
      ...(options.startSeconds !== undefined ? ["-ss", String(Math.max(0, options.startSeconds))] : []),
      "-i", filePath,
      ...(options.durationSeconds !== undefined ? ["-t", String(Math.max(0.1, options.durationSeconds))] : []),
      "-vn",
      "-ac", "1",
      "-ar", "16000",
      "-c:a", "pcm_s16le",
      "-f", "segment",
      "-segment_time", String(segmentSeconds),
      "-reset_timestamps", "1",
      path.join(directory, "audio-%03d.wav")
    ];
    try {
      await execFileAsync(ffmpegBinary(), args, { timeout: 300_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    } catch (error) {
      throw new Error(`Unable to extract audio for transcription: ${error instanceof Error ? error.message : String(error)}`);
    }
    const files = (await fs.readdir(directory)).filter((name) => name.endsWith(".wav")).sort();
    if (files.length === 0) throw new Error("No audio could be extracted from the selected media.");
    return Promise.all(
      files.map(async (name, index) => ({
        data: await fs.readFile(path.join(directory, name)),
        offsetSeconds: index * segmentSeconds
      }))
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
