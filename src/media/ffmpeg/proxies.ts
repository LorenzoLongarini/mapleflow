import path from "node:path";
import { runFfmpeg } from "./run.js";

/**
 * Create a seek-friendly, video-only editing proxy. The original media is
 * still used for export and audio; this smaller stream is only decoded by the
 * program monitor when several visual lanes are active at once.
 */
export async function encodeVideoPreviewProxy(filePath: string, outputPath: string, durationSeconds = 0): Promise<void> {
  // A long 4K source can take longer to transcode than it lasts on a modest
  // machine; the allowance grows with the footage instead of being fixed.
  const timeoutMs = Math.max(15 * 60_000, Math.round(durationSeconds * 4_000));
  await runFfmpeg([
    "-y",
    "-i", filePath,
    "-map", "0:v:0",
    "-an",
    "-sn",
    "-dn",
    "-vf", "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30",
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-preset", "veryfast",
    "-crf", "24",
    "-g", "30",
    "-keyint_min", "15",
    "-sc_threshold", "0",
    "-movflags", "+faststart",
    outputPath
  ], { timeoutMs });
}

export async function encodePngSequence(framesDir: string, fps: number, outputPath: string): Promise<void> {
  await runFfmpeg([
    "-y",
    "-framerate", String(Math.max(1, Math.min(60, Math.round(fps)))),
    "-i", path.join(framesDir, "frame-%04d.png"),
    "-c:v", "qtrle",
    outputPath
  ], { timeoutMs: 180_000 });
}
