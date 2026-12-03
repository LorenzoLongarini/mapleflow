import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export function ffmpegBinary(): string {
  return normalizePackagedBinaryPath(process.env.FFMPEG_PATH || optionalStaticBinary("ffmpeg-static") || "ffmpeg");
}

export function ffprobeBinary(): string {
  const override = process.env.FFPROBE_PATH;
  if (override) return override;
  try {
    const imported = require("ffprobe-static") as { path?: unknown };
    if (typeof imported.path === "string" && imported.path.length > 0) return normalizePackagedBinaryPath(imported.path);
  } catch {
    // Fall back to PATH below.
  }
  return normalizePackagedBinaryPath("ffprobe");
}

export function normalizePackagedBinaryPath(binaryPath: string): string {
  return binaryPath.replace(/app\.asar(?=[\\/])/, "app.asar.unpacked");
}

function optionalStaticBinary(packageName: string): string | undefined {
  try {
    const imported = require(packageName) as unknown;
    return typeof imported === "string" && imported.length > 0 ? imported : undefined;
  } catch {
    return undefined;
  }
}
