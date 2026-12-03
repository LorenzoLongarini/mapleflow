import fs from "node:fs/promises";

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
