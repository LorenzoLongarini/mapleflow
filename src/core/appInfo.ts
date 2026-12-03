import { readFileSync } from "node:fs";
import { appPath } from "./paths.js";

let cachedVersion: string | undefined;

/** Version from package.json, so the MCP server and the installer never disagree. */
export function appVersion(): string {
  if (cachedVersion === undefined) {
    try {
      const manifest = JSON.parse(readFileSync(appPath("package.json"), "utf8")) as { version?: unknown };
      cachedVersion = typeof manifest.version === "string" ? manifest.version : "0.0.0";
    } catch {
      cachedVersion = "0.0.0";
    }
  }
  return cachedVersion;
}
