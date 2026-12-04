import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { userDataPath } from "../core/paths.js";

const maxEntries = 300;

export interface TranscriptRequest {
  filePath: string;
  startSeconds?: number;
  durationSeconds?: number;
  language?: string;
  endpoint: string;
  model: string;
  /** One segment per spoken word instead of one per phrase. */
  words?: boolean;
}

/**
 * Transcribing is by far the slowest thing the editor does, and assistants ask
 * for the same source more than once. A transcript is kept for as long as the
 * file it came from is unchanged (same path, size and modification time).
 * Returns undefined for audio that cannot be cached, such as a temporary mix.
 */
export async function transcriptCachePath(request: TranscriptRequest): Promise<string | undefined> {
  const resolved = path.resolve(request.filePath);
  if (isInside(os.tmpdir(), resolved)) return undefined;
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    return undefined;
  }
  const key = createHash("sha1")
    .update(
      JSON.stringify([
        resolved.toLowerCase(),
        stat.size,
        Math.round(stat.mtimeMs),
        request.startSeconds ?? 0,
        request.durationSeconds ?? null,
        request.language ?? null,
        request.endpoint,
        request.model,
        // Appended only for word timing, so phrase transcripts cached earlier stay valid.
        ...(request.words ? ["words"] : [])
      ])
    )
    .digest("hex");
  return path.join(cacheDirectory(), `${key}.json`);
}

export async function readCachedTranscript<T>(cachePath: string | undefined): Promise<T | undefined> {
  if (!cachePath) return undefined;
  try {
    return JSON.parse(await fs.readFile(cachePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Best effort: a transcript that could not be cached is still a transcript. */
export async function writeCachedTranscript(cachePath: string | undefined, transcript: unknown): Promise<void> {
  if (!cachePath) return;
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(transcript), "utf8");
    await pruneOldest();
  } catch {
    // The cache directory may be read-only or full.
  }
}

async function pruneOldest(): Promise<void> {
  const directory = cacheDirectory();
  const names = (await fs.readdir(directory)).filter((name) => name.endsWith(".json"));
  if (names.length <= maxEntries) return;
  const aged = await Promise.all(
    names.map(async (name) => ({ name, modified: (await fs.stat(path.join(directory, name))).mtimeMs }))
  );
  aged.sort((left, right) => left.modified - right.modified);
  for (const { name } of aged.slice(0, names.length - maxEntries)) {
    await fs.rm(path.join(directory, name), { force: true });
  }
}

function cacheDirectory(): string {
  return userDataPath("cache", "transcripts");
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
