import fs from "node:fs/promises";
import path from "node:path";
import { readAppSettings } from "../app/appSettings.js";
import { defaultProjectPath } from "../core/paths.js";

export { defaultProjectPath };

/** Where a running MapleFlow window publishes its live session. */
export const mapleFlowMcpHost = "127.0.0.1";
export const mapleFlowMcpPort = 19789;

export const projectPathEnvVar = "MAPLEFLOW_PROJECT";
export const endpointEnvVar = "MAPLEFLOW_MCP_URL";
export const attachEnvVar = "MAPLEFLOW_MCP_ATTACH";

export type ProjectSource = "argument" | "environment" | "recent" | "default";

export interface ResolvedProject {
  projectPath: string;
  source: ProjectSource;
  /** True when the package did not exist and has to be created. */
  createIfMissing: boolean;
}

export function defaultMcpEndpoint(): string {
  return process.env[endpointEnvVar]?.trim() || `http://${mapleFlowMcpHost}:${mapleFlowMcpPort}/mcp`;
}

/**
 * Claude and Codex launch MCP servers with a fixed command line and no working
 * project, so the server has to pick one itself.  Explicit wins, then the
 * environment, then whatever the user had open last, and only then the default
 * package.
 */
export async function resolveProjectPath(options: {
  projectPath?: string;
  createProject?: boolean;
} = {}): Promise<ResolvedProject> {
  const explicit = options.projectPath?.trim();
  if (explicit) {
    return {
      projectPath: path.resolve(explicit),
      source: "argument",
      createIfMissing: options.createProject ?? !(await exists(explicit))
    };
  }

  const fromEnvironment = process.env[projectPathEnvVar]?.trim();
  if (fromEnvironment) {
    return {
      projectPath: path.resolve(fromEnvironment),
      source: "environment",
      createIfMissing: options.createProject ?? !(await exists(fromEnvironment))
    };
  }

  const recent = await mostRecentProject();
  if (recent) return { projectPath: recent, source: "recent", createIfMissing: false };

  return { projectPath: defaultProjectPath(), source: "default", createIfMissing: true };
}

export function shouldAttach(options: { attach?: boolean } = {}): boolean {
  if (options.attach !== undefined) return options.attach;
  const fromEnvironment = process.env[attachEnvVar]?.trim().toLowerCase();
  if (fromEnvironment === "0" || fromEnvironment === "false" || fromEnvironment === "no") return false;
  return true;
}

async function mostRecentProject(): Promise<string | undefined> {
  try {
    const settings = await readAppSettings();
    for (const candidate of settings.recentProjects) {
      if (await exists(candidate)) return path.resolve(candidate);
    }
  } catch {
    // A missing or corrupt settings file must never stop the MCP server.
  }
  return undefined;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}
