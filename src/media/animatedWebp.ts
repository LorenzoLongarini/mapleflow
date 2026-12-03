import fs from "node:fs/promises";

export async function inspectAnimatedWebpFile(filePath: string): Promise<{
  animated: boolean;
  duration?: number;
  frameCount?: number;
  width?: number;
  height?: number;
}> {
  try {
    return inspectAnimatedWebpBuffer(await fs.readFile(filePath));
  } catch {
    return { animated: false };
  }
}

/** Reads WebP RIFF chunks without decoding or re-encoding the original asset. */
export function inspectAnimatedWebpBuffer(buffer: Uint8Array): {
  animated: boolean;
  duration?: number;
  frameCount?: number;
  width?: number;
  height?: number;
} {
  const data = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (data.length < 20 || data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WEBP") {
    return { animated: false };
  }
  let offset = 12;
  let animated = false;
  let durationMs = 0;
  let frameCount = 0;
  let width: number | undefined;
  let height: number | undefined;
  while (offset + 8 <= data.length) {
    const fourcc = data.toString("ascii", offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const payload = offset + 8;
    if (fourcc === "VP8X" && payload + 10 <= data.length) {
      width = 1 + data[payload + 4] + (data[payload + 5] << 8) + (data[payload + 6] << 16);
      height = 1 + data[payload + 7] + (data[payload + 8] << 8) + (data[payload + 9] << 16);
    }
    if (fourcc === "ANIM") animated = true;
    if (fourcc === "ANMF" && payload + 15 <= data.length) {
      animated = true;
      frameCount += 1;
      durationMs += data[payload + 12] | (data[payload + 13] << 8) | (data[payload + 14] << 16);
    }
    offset = payload + size + (size % 2);
  }
  return {
    animated,
    ...(animated && durationMs > 0 ? { duration: durationMs / 1000 } : {}),
    ...(animated && frameCount > 0 ? { frameCount } : {}),
    ...(width && height ? { width, height } : {})
  };
}
