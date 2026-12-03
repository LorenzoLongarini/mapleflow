import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Root of the application: the repository checkout in development and
 * `app.asar` in a packaged build. Resolved from this module's own location so
 * it does not depend on the working directory - MCP clients launch the server
 * from whatever folder the user happens to be in.
 */
function appRoot(): string {
  // dist/src/core/paths.js -> three levels up.
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
}

export function appPath(...segments: string[]): string {
  return path.join(appRoot(), ...segments);
}

/**
 * Where a bundled native runtime may live, most specific first: the packaged
 * app keeps them in Electron's resources directory, a checkout in `vendor/`.
 */
export function runtimeCandidates(...segments: string[]): string[] {
  const candidates: string[] = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, ...segments));
  candidates.push(appPath("vendor", ...segments));
  return candidates;
}

/** The project opened when the user never named one. */
export function defaultProjectPath(): string {
  return userDataPath("Untitled.mapleflow");
}

/** `%LOCALAPPDATA%\MapleFlow` - settings, presets, speech models and default projects. */
export function userDataPath(...segments: string[]): string {
  const root = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(root, "MapleFlow", ...segments);
}
