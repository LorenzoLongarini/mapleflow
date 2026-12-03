import { inflateRawSync } from "node:zlib";
import { ToolError } from "../core/errors.js";

/** A usable Lottie must parse and contain actual animated layers. */
export function isValidLottieJson(data: Buffer): boolean {
  try {
    const parsed = JSON.parse(data.toString("utf8")) as { layers?: unknown[]; op?: number; fr?: number };
    return Array.isArray(parsed.layers) && parsed.layers.length > 0 && Number(parsed.op ?? 0) > 0;
  } catch {
    return false;
  }
}

export function bufferLooksLikeZip(buffer: Buffer): boolean {
  return buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05);
}

/** Minimal ZIP reader for dotLottie files: finds the animation JSON entry. */
export function extractDotLottieAnimation(buffer: Buffer): Buffer {
  let eocd = -1;
  const minEocd = Math.max(0, buffer.length - 65557);
  for (let index = buffer.length - 22; index >= minEocd; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) throw new ToolError("Invalid .lottie file: ZIP directory not found.");
  const entryCount = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries: Array<{ name: string; method: number; compressedSize: number; localOffset: number }> = [];
  for (let index = 0; index < entryCount && offset + 46 <= buffer.length; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    entries.push({ name, method, compressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  const candidate = entries.find((entry) => /animations\/.*\.json$/i.test(entry.name))
    ?? entries.find((entry) => entry.name.toLowerCase().endsWith(".json") && !/manifest\.json$/i.test(entry.name));
  if (!candidate) throw new ToolError("No animation JSON found inside the .lottie file.");
  const local = candidate.localOffset;
  if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) {
    throw new ToolError("Invalid .lottie file: corrupt entry header.");
  }
  const nameLength = buffer.readUInt16LE(local + 26);
  const extraLength = buffer.readUInt16LE(local + 28);
  const dataStart = local + 30 + nameLength + extraLength;
  const raw = buffer.subarray(dataStart, dataStart + candidate.compressedSize);
  if (candidate.method === 0) return Buffer.from(raw);
  if (candidate.method === 8) {
    try {
      return Buffer.from(inflateRawSync(raw));
    } catch {
      throw new ToolError("Unable to decompress the animation inside the .lottie file.");
    }
  }
  throw new ToolError("Unsupported compression method inside the .lottie file.");
}
