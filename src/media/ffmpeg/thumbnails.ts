import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeTempDirectory } from "../../core/files.js";
import { inspectMediaFile } from "../ffprobe.js";
import { round, runFfmpeg } from "./run.js";

export interface EncodedImage {
  timestamp: number;
  base64: string;
  mediaType: "image/jpeg" | "image/png" | "image/svg+xml";
  width?: number;
  height?: number;
}

export async function extractJpegFrames(
  filePath: string,
  options: { startSeconds?: number; endSeconds?: number; maxFrames?: number; maxDimension?: number } = {}
): Promise<EncodedImage[]> {
  const maxFrames = Math.max(1, Math.min(options.maxFrames ?? 6, 48));
  const start = Math.max(0, options.startSeconds ?? 0);
  const end = options.endSeconds && options.endSeconds > start ? options.endSeconds : start + Math.max(1, maxFrames);
  const timestamps = sampleTimestamps(start, end, maxFrames);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-frames-"));
  try {
    const frames: EncodedImage[] = [];
    for (const [index, timestamp] of timestamps.entries()) {
      const out = path.join(dir, `frame-${index}.jpg`);
      try {
        await runFfmpeg([
          "-y",
          "-ss",
          String(timestamp),
          "-i",
          filePath,
          "-frames:v",
          "1",
          "-vf",
          `scale='min(${options.maxDimension ?? 512},iw)':-2`,
          "-q:v",
          "3",
          out
        ]);
        frames.push({
          timestamp,
          base64: (await fs.readFile(out)).toString("base64"),
          mediaType: "image/jpeg"
        });
      } catch {
        // Some demuxers fail seeks near or beyond EOF; keep any frames that did decode.
      }
    }
    return frames;
  } finally {
    await removeTempDirectory(dir);
  }
}

export async function encodeImagePreview(filePath: string, maxDimension = 512): Promise<EncodedImage> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-image-"));
  try {
    const out = path.join(dir, "preview.jpg");
    await runFfmpeg([
      "-y",
      "-i",
      filePath,
      "-frames:v",
      "1",
      "-vf",
      `scale='min(${maxDimension},iw)':-2`,
      "-q:v",
      "3",
      out
    ]);
    return {
      timestamp: 0,
      base64: (await fs.readFile(out)).toString("base64"),
      mediaType: "image/jpeg"
    };
  } finally {
    await removeTempDirectory(dir);
  }
}

export async function renderWaveformPng(filePath: string, options: { width?: number; height?: number } = {}): Promise<EncodedImage> {
  const width = Math.max(320, Math.min(32_000, Math.round(options.width ?? 3200)));
  const height = Math.max(48, Math.min(512, Math.round(options.height ?? 220)));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-waveform-"));
  try {
    const out = path.join(dir, "waveform.raw");
    const metadata = await inspectMediaFile(filePath, "audio").catch(() => null);
    const duration = Math.max(0.1, Number(metadata?.duration ?? 60));
    const sampleRate = Math.max(100, Math.min(8_000, Math.ceil((width / duration) * 4)));
    await runFfmpeg([
      "-y",
      "-i",
      filePath,
      "-vn",
      "-ac", "1",
      "-ar", String(sampleRate),
      "-c:a", "pcm_s16le",
      "-f", "s16le",
      out
    ]);
    const pcm = await fs.readFile(out);
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
    const peaks: number[] = [];
    for (let x = 0; x < width; x += 1) {
      const start = Math.floor((x / width) * samples.length);
      const end = Math.max(start + 1, Math.floor(((x + 1) / width) * samples.length));
      let peak = 0;
      for (let index = start; index < Math.min(end, samples.length); index += 1) {
        peak = Math.max(peak, Math.abs(samples[index] / 32768));
      }
      peaks.push(Math.sqrt(peak));
    }
    const middle = height / 2;
    const amplitude = height * 0.43;
    const upper = peaks.map((peak, index) => `${index},${round(middle - Math.max(0.7, peak * amplitude))}`).join(" L");
    const lower = peaks.map((_peak, index) => `${width - 1 - index},${round(middle + Math.max(0.7, peaks[width - 1 - index] * amplitude))}`).join(" L");
    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">`,
      `<defs><linearGradient id="wave" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d8ffeb"/><stop offset="0.5" stop-color="#71d6a6"/><stop offset="1" stop-color="#39a779"/></linearGradient></defs>`,
      `<path d="M${upper} L${lower} Z" fill="url(#wave)"/>`,
      `<path d="M0 ${round(middle)} H${width}" stroke="#dfffee" stroke-opacity=".28" stroke-width=".6" vector-effect="non-scaling-stroke"/>`,
      `</svg>`
    ].join("");
    return {
      timestamp: 0,
      base64: Buffer.from(svg).toString("base64"),
      mediaType: "image/svg+xml",
      width,
      height
    };
  } finally {
    await removeTempDirectory(dir);
  }
}

function sampleTimestamps(start: number, end: number, count: number): number[] {
  const span = Math.max(end - start, 0.001);
  return Array.from({ length: count }, (_, index) => Number((start + (span * (index + 0.5)) / count).toFixed(3)));
}
