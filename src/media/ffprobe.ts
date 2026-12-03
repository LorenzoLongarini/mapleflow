import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ClipType } from "../core/types.js";
import { ffprobeBinary } from "./binaries.js";

const execFileAsync = promisify(execFile);

export interface MediaMetadata {
  duration?: number;
  sourceWidth?: number;
  sourceHeight?: number;
  sourceFPS?: number;
  hasAudio?: boolean;
  videoCodec?: string;
  hasAlpha?: boolean;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  pix_fmt?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  tags?: Record<string, string>;
}

interface FfprobeFormat {
  duration?: string;
}

interface FfprobePayload {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

export async function inspectMediaFile(filePath: string, type: ClipType): Promise<MediaMetadata> {
  try {
    const { stdout } = await execFileAsync(
      ffprobeBinary(),
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        filePath
      ],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
    );
    return metadataFromFfprobe(JSON.parse(stdout) as FfprobePayload, type);
  } catch {
    return {};
  }
}

export function metadataFromFfprobe(payload: FfprobePayload, type: ClipType): MediaMetadata {
  const streams = payload.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.some((stream) => stream.codec_type === "audio");
  const duration = finiteNumber(payload.format?.duration);
  const metadata: MediaMetadata = {};

  if (duration !== undefined && duration > 0) metadata.duration = duration;
  if (video?.width) metadata.sourceWidth = video.width;
  if (video?.height) metadata.sourceHeight = video.height;
  if (video?.codec_name) metadata.videoCodec = video.codec_name;
  if (video) metadata.hasAlpha = video.tags?.alpha_mode === "1" || pixelFormatHasAlpha(video.pix_fmt);

  const fps = parseRate(video?.avg_frame_rate) ?? parseRate(video?.r_frame_rate);
  if (fps !== undefined && fps > 0) metadata.sourceFPS = fps;

  if (type === "video") metadata.hasAudio = audio;
  if (type === "audio") metadata.hasAudio = true;

  return metadata;
}

function pixelFormatHasAlpha(pixelFormat: string | undefined): boolean {
  return /^(?:yuva|rgba|bgra|argb|abgr|gbrap|ya)/i.test(pixelFormat ?? "");
}

function finiteNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseRate(value: string | undefined): number | undefined {
  if (!value || value === "0/0") return undefined;
  const parts = value.split("/");
  if (parts.length === 1) return finiteNumber(parts[0]);
  const numerator = Number(parts[0]);
  const denominator = Number(parts[1]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return undefined;
  return numerator / denominator;
}
