import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a scratch directory once the work in it is done. On Windows an
 * antivirus scanner or the indexer often still holds a freshly written file
 * for a moment, so the removal is retried; and because the work itself has
 * already succeeded or failed by now, a directory that still cannot be
 * removed is left behind rather than reported as the outcome.
 */
export async function removeTempDirectory(directory: string): Promise<void> {
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
}

/** A scratch directory made with mkdtemp: "mapleflow-<job>-" and six random characters. */
const scratchDirectoryName = /^mapleflow-[a-z0-9-]+-[A-Za-z0-9]{6}$/;
const staleAfterMs = 24 * 60 * 60 * 1000;

/**
 * Remove scratch directories an earlier run left in the system temp folder.
 * Every job removes its own directory when it ends, so what remains comes
 * from a process that was killed mid-job, and a render can leave gigabytes.
 * Only directories untouched for a day go: a job still running, here or in
 * another MapleFlow process, keeps writing to its own.
 */
export async function removeStaleTempDirectories(
  options: { directory?: string; olderThanMs?: number; now?: number } = {}
): Promise<number> {
  const directory = options.directory ?? os.tmpdir();
  const cutoff = (options.now ?? Date.now()) - (options.olderThanMs ?? staleAfterMs);
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !scratchDirectoryName.test(entry.name)) continue;
    const target = path.join(directory, entry.name);
    try {
      if (await lastChange(target) > cutoff) continue;
      await fs.rm(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Still held by something, or gone already: the next start tries again.
    }
  }
  return removed;
}

/** The directory's own time changes only when a file is added or removed, not while one grows. */
async function lastChange(directory: string): Promise<number> {
  let latest = (await fs.stat(directory)).mtimeMs;
  for (const name of await fs.readdir(directory)) {
    const stat = await fs.stat(path.join(directory, name)).catch(() => undefined);
    if (stat && stat.mtimeMs > latest) latest = stat.mtimeMs;
  }
  return latest;
}
