import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

type CacheType = "thumb" | "wave";

/**
 * Cached renders belong to a source file, not just to an asset: relinking an
 * asset points the same id at different media, and undoing the relink points
 * it back. Keying on both keeps each file's thumbnail and waveform apart.
 */
function getCachePath(projectPath: string, assetId: string, sourcePath: string, type: CacheType): string {
  const ext = type === "thumb" ? "jpg" : "png";
  const cacheKey = type === "wave" ? "wave-v4-smooth-bars" : type;
  const source = createHash("sha1").update(path.resolve(sourcePath).toLowerCase()).digest("hex").slice(0, 8);
  return path.join(projectPath, "cache", `${assetId}-${source}-${cacheKey}.${ext}`);
}

export async function readCache(
  projectPath: string | undefined,
  assetId: string,
  sourcePath: string,
  type: CacheType
): Promise<string | null> {
  if (!projectPath) return null;
  try {
    const data = await fs.readFile(getCachePath(projectPath, assetId, sourcePath, type));
    return data.toString("base64");
  } catch {
    return null;
  }
}

export async function writeCache(
  projectPath: string | undefined,
  assetId: string,
  sourcePath: string,
  type: CacheType,
  base64: string
): Promise<void> {
  if (!projectPath) return;
  const cachePath = getCachePath(projectPath, assetId, sourcePath, type);
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, Buffer.from(base64, "base64"));
  } catch {
    // Cache writes are best-effort and should not fail the caller.
  }
}
