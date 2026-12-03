import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { userDataPath } from "../core/paths.js";

export type TranscriptionEngine = "whisper";
export const generationProviders = ["gemini", "openai", "replicate", "stability"] as const;
export type GenerationProvider = (typeof generationProviders)[number];

export interface AppSettings {
  recentProjects: string[];
  transcriptionEngine: TranscriptionEngine;
  whisperEndpoint: string;
  whisperModel: string;
  /** Cloud provider selected in the generation workspace. */
  generationProvider: GenerationProvider;
}

const defaultSettings: AppSettings = {
  recentProjects: [],
  transcriptionEngine: "whisper",
  whisperEndpoint: "local",
  whisperModel: "large-v3-turbo-q5_0",
  generationProvider: "gemini"
};

const maxRecentProjects = 8;
/**
 * A recent project on a disconnected drive must never make the project picker
 * appear frozen.  Keep a timed-out entry until it can be checked again rather
 * than treating it as deleted.
 */
const recentProjectCheckTimeoutMs = 250;

// The settings file is shared by the start screen, project switching and the
// desktop process.  Serialising read-modify-write operations prevents a
// project deletion and a just-created project from overwriting each other's
// recent-project update.
let settingsQueue: Promise<void> = Promise.resolve();

export async function readAppSettings(): Promise<AppSettings> {
  return withSettingsLock(readAppSettingsUnlocked);
}

export async function writeAppSettings(input: Partial<AppSettings>): Promise<AppSettings> {
  return withSettingsLock(async () => {
    const current = await readAppSettingsUnlocked();
    const normalized = normalizeSettings({ ...current, ...input });
    const next = {
      ...normalized,
      recentProjects: await existingRecentProjects(normalized.recentProjects)
    };
    await writeSettingsFile(settingsPath(), next);
    return next;
  });
}

async function readAppSettingsUnlocked(): Promise<AppSettings> {
  const { settings, filePath, stored } = await readStoredSettingsUnlocked();
  const recentProjects = await existingRecentProjects(settings.recentProjects);
  const cleaned = { ...settings, recentProjects };
  if (stored && !samePaths(settings.recentProjects, recentProjects)) {
    await writeSettingsFile(filePath, cleaned);
  }
  return cleaned;
}

async function writeSettingsFile(filePath: string, settings: AppSettings): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function recordRecentProject(projectPath: string): Promise<AppSettings> {
  const trimmed = normalizeRecentProjectPath(projectPath);
  // Skip throwaway projects (e.g. from the test suite) so they don't clutter the recent list.
  if (!trimmed || isTemporaryProjectPath(trimmed)) return readAppSettings();
  return withSettingsLock(async () => {
    const current = await readStoredSettingsUnlocked();
    const recentProjects = [
      trimmed,
      ...current.settings.recentProjects.filter((entry) => !sameProjectPath(entry, trimmed))
    ].slice(0, maxRecentProjects);
    const next = { ...current.settings, recentProjects };
    await writeSettingsFile(current.filePath, next);
    return next;
  });
}

/** Remove a project that no longer exists from the persistent recent list. */
export async function removeRecentProject(projectPath: string): Promise<AppSettings> {
  const normalized = normalizeRecentProjectPath(projectPath);
  if (!normalized) return readAppSettings();
  return withSettingsLock(async () => {
    // Do not stat every other recent project here: this path is called while
    // deleting a project and has to be quick even with an offline network
    // drive in the list.
    const current = await readStoredSettingsUnlocked();
    const next = {
      ...current.settings,
      recentProjects: current.settings.recentProjects.filter((entry) => !sameProjectPath(entry, normalized))
    };
    await writeSettingsFile(current.filePath, next);
    return next;
  });
}

function normalizeSettings(input: Partial<AppSettings>): AppSettings {
  return {
    recentProjects: normalizeRecentProjects(input.recentProjects),
    // Speech-to-text is always local. Gemini remains available exclusively
    // for image/video generation and legacy settings are migrated on read.
    transcriptionEngine: "whisper",
    whisperEndpoint: typeof input.whisperEndpoint === "string" && input.whisperEndpoint.trim()
      ? normalizeWhisperEndpoint(input.whisperEndpoint)
      : defaultSettings.whisperEndpoint,
    whisperModel: typeof input.whisperModel === "string" && input.whisperModel.trim() && input.whisperModel !== "whisper-1"
      ? input.whisperModel.trim()
      : defaultSettings.whisperModel,
    generationProvider: isGenerationProvider(input.generationProvider)
      ? input.generationProvider
      : defaultSettings.generationProvider
  };
}

function isGenerationProvider(value: unknown): value is GenerationProvider {
  return typeof value === "string" && (generationProviders as readonly string[]).includes(value);
}

function settingsPath(): string {
  return userDataPath("settings.json");
}

function normalizeWhisperEndpoint(value: string): string {
  const endpoint = value.trim().replace(/\/+$/, "");
  return endpoint === "http://127.0.0.1:9000" || endpoint === "http://localhost:9000" ? "local" : endpoint;
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function existingRecentProjects(entries: string[]): Promise<string[]> {
  const checks = await Promise.all(entries.map(existingRecentProject));
  return checks.filter((entry): entry is string => Boolean(entry));
}

function samePaths(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((entry, index) => sameProjectPath(entry, right[index]));
}

/** Reads the settings file as stored, without checking that recent projects still exist. */
async function readStoredSettingsUnlocked(): Promise<{ settings: AppSettings; filePath: string; stored: boolean }> {
  const filePath = settingsPath();
  try {
    const data = await fs.readFile(filePath, "utf8");
    return { settings: normalizeSettings(JSON.parse(data) as Partial<AppSettings>), filePath, stored: true };
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return { settings: { ...defaultSettings }, filePath, stored: false };
  }
}

async function existingRecentProject(entry: string): Promise<string | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const check = fs.stat(entry)
    .then((stat) => stat.isDirectory() ? entry : undefined)
    .catch(() => undefined);
  const deadline = new Promise<string>((resolve) => {
    timeout = setTimeout(() => resolve(entry), recentProjectCheckTimeoutMs);
    timeout.unref?.();
  });
  try {
    return await Promise.race([check, deadline]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function normalizeRecentProjects(value: unknown): string[] {
  if (!Array.isArray(value)) return [...defaultSettings.recentProjects];
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const normalized = normalizeRecentProjectPath(entry);
    if (!normalized) continue;
    const key = projectPathKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push(normalized);
    if (entries.length === maxRecentProjects) break;
  }
  return entries;
}

function normalizeRecentProjectPath(value: string): string {
  const trimmed = value.trim();
  return trimmed ? path.resolve(trimmed) : "";
}

function sameProjectPath(left: string, right: string): boolean {
  return projectPathKey(left) === projectPathKey(right);
}

function projectPathKey(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

function isTemporaryProjectPath(projectPath: string): boolean {
  const relative = path.relative(path.resolve(os.tmpdir()), projectPath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function withSettingsLock<T>(work: () => Promise<T>): Promise<T> {
  const previous = settingsQueue;
  let release!: () => void;
  settingsQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
  }
}
