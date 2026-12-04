import fs from "node:fs/promises";
import path from "node:path";
import { userDataPath } from "../core/paths.js";
import type { SilenceSettings } from "../media/silence.js";

/**
 * A preset is the user's house style for one kind of video: the project format,
 * named text styles, and the editorial rules an assistant should follow. The
 * structured parts are applied by the editor; the rules are prose on purpose,
 * because "keep the music 4 dB under the voice" is an instruction, not a field.
 */
export interface Preset {
  name: string;
  /** One line saying when this preset is the right one. */
  description?: string;
  project?: ProjectFormat;
  /** Named styles such as "title" or "caption", used by add_texts and add_captions. */
  textStyles?: Record<string, TextStylePreset>;
  /** How tight dead-air cuts are for this kind of video; detect_silence starts from these. */
  silence?: SilenceSettings;
  /** Where this kind of video is found and where the finished one goes. */
  folders?: PresetFolders;
  rules?: string[];
}

export interface PresetFolders {
  /** Folder the raw recordings are in. */
  input?: string;
  /** Folder exports go to. */
  output?: string;
}

export interface ProjectFormat {
  fps?: number;
  width?: number;
  height?: number;
  backgroundColor?: string;
}

export interface TextStylePreset {
  fontName?: string;
  fontSize?: number;
  color?: string;
  alignment?: "left" | "center" | "right";
  /** Box behind the text: colour, opacity 0-1, padding and corner radius in pixels. */
  box?: false | { color?: string; opacity?: number; paddingX?: number; paddingY?: number; radius?: number };
  shadow?: boolean;
  /** Outline colour, or false for none. */
  outline?: false | string;
  transform?: { centerX?: number; centerY?: number; width?: number; height?: number; rotation?: number };
}

export interface StoredPreset extends Preset {
  id: string;
}

export class PresetError extends Error {}

function presetsDirectory(): string {
  return userDataPath("presets");
}

export async function listPresets(): Promise<StoredPreset[]> {
  let files: string[];
  try {
    files = await fs.readdir(presetsDirectory());
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const presets: StoredPreset[] = [];
  for (const file of files.filter((name) => name.endsWith(".json")).sort()) {
    // One unreadable file must not hide every other preset.
    const preset = await readPreset(path.basename(file, ".json")).catch(() => undefined);
    if (preset) presets.push(preset);
  }
  return presets;
}

export async function readPreset(id: string): Promise<StoredPreset> {
  const presetId = requireId(id);
  let data: string;
  try {
    data = await fs.readFile(presetPath(presetId), "utf8");
  } catch (error) {
    if (isNotFound(error)) throw new PresetError(`Preset not found: ${presetId}`);
    throw error;
  }
  return { id: presetId, ...normalizePreset(JSON.parse(data)) };
}

/** Creates or replaces a preset. Without an id, one is derived from the name. */
export async function savePreset(input: unknown, id?: string): Promise<StoredPreset> {
  const preset = normalizePreset(input);
  const presetId = id ? requireId(id) : slugify(preset.name);
  if (!presetId) throw new PresetError("The preset name must contain at least one letter or digit.");
  await fs.mkdir(presetsDirectory(), { recursive: true });
  const filePath = presetPath(presetId);
  const tempPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(preset, null, 2)}\n`, "utf8");
  await fs.rename(tempPath, filePath);
  return { id: presetId, ...preset };
}

export async function deletePreset(id: string): Promise<boolean> {
  try {
    await fs.unlink(presetPath(requireId(id)));
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** The style a preset defines under `styleName`, or a clear error naming the ones it has. */
export function presetTextStyle(preset: StoredPreset, styleName: string): TextStylePreset {
  const style = preset.textStyles?.[styleName];
  if (!style) {
    const available = Object.keys(preset.textStyles ?? {});
    throw new PresetError(
      available.length > 0
        ? `Preset '${preset.id}' has no text style '${styleName}'. Available: ${available.join(", ")}.`
        : `Preset '${preset.id}' defines no text styles.`
    );
  }
  return style;
}

export interface InputFile {
  path: string;
  megabytes: number;
  /** Day the file was last written, as YYYY-MM-DD. */
  modified: string;
}

const inputFileTypes = /\.(mp4|mov|mkv|webm|avi|m4v|mts|mp3|wav|m4a|aac|flac|ogg|jpe?g|png|webp|heic)$/i;

/**
 * The media files in a preset's input folder, newest first: what the user
 * most likely wants to edit next. Subfolders are not searched.
 */
export async function listInputFiles(folder: string, limit = 30): Promise<{ files: InputFile[]; more: number }> {
  let entries;
  try {
    entries = await fs.readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) throw new PresetError(`The preset's input folder does not exist: ${folder}`);
    throw error;
  }
  const files: Array<InputFile & { time: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !inputFileTypes.test(entry.name)) continue;
    const filePath = path.join(folder, entry.name);
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (!stat) continue;
    files.push({
      path: filePath,
      megabytes: Math.round(stat.size / 104_857.6) / 10,
      modified: stat.mtime.toISOString().slice(0, 10),
      time: stat.mtimeMs
    });
  }
  files.sort((a, b) => b.time - a.time);
  return {
    files: files.slice(0, limit).map(({ time: _time, ...file }) => file),
    more: Math.max(0, files.length - limit)
  };
}

function normalizePreset(input: unknown): Preset {
  const source = record(input, "preset");
  const name = typeof source.name === "string" ? source.name.trim() : "";
  if (!name) throw new PresetError("A preset needs a name.");

  const preset: Preset = { name };
  if (typeof source.description === "string" && source.description.trim()) {
    preset.description = source.description.trim();
  }

  if (source.project !== undefined) {
    const project = record(source.project, "project");
    const format: ProjectFormat = {};
    for (const key of ["fps", "width", "height"] as const) {
      if (project[key] === undefined) continue;
      format[key] = positiveInteger(project[key], `project.${key}`);
    }
    if (project.backgroundColor !== undefined) format.backgroundColor = hexColor(project.backgroundColor, "project.backgroundColor");
    if (Object.keys(format).length > 0) preset.project = format;
  }

  if (source.textStyles !== undefined) {
    const styles: Record<string, TextStylePreset> = {};
    for (const [styleName, value] of Object.entries(record(source.textStyles, "textStyles"))) {
      styles[styleName] = normalizeTextStyle(value, `textStyles.${styleName}`);
    }
    if (Object.keys(styles).length > 0) preset.textStyles = styles;
  }

  if (source.silence !== undefined) {
    const silence = normalizeSilence(record(source.silence, "silence"));
    if (Object.keys(silence).length > 0) preset.silence = silence;
  }

  if (source.folders !== undefined) {
    const input = record(source.folders, "folders");
    const folders: PresetFolders = {};
    for (const key of ["input", "output"] as const) {
      if (input[key] === undefined) continue;
      const folder = typeof input[key] === "string" ? input[key].trim() : "";
      if (!folder || !path.isAbsolute(folder)) {
        throw new PresetError(`folders.${key} must be a full folder path such as C:\\Users\\me\\Videos\\Raw.`);
      }
      folders[key] = path.normalize(folder);
    }
    if (Object.keys(folders).length > 0) preset.folders = folders;
  }

  if (source.rules !== undefined) {
    if (!Array.isArray(source.rules)) throw new PresetError("rules must be a list of sentences.");
    const rules = source.rules
      .filter((rule): rule is string => typeof rule === "string")
      .map((rule) => rule.trim())
      .filter(Boolean);
    if (rules.length > 0) preset.rules = rules;
  }
  return preset;
}

function normalizeSilence(source: Record<string, unknown>): SilenceSettings {
  const silence: SilenceSettings = {};
  if (source.thresholdDb !== undefined) {
    const threshold = source.thresholdDb;
    if (threshold !== "auto" && (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold > 0)) {
      throw new PresetError("silence.thresholdDb must be 'auto' or a level in dB such as -35.");
    }
    silence.thresholdDb = threshold;
  }
  if (source.minSilenceSeconds !== undefined) {
    silence.minSilenceSeconds = positiveNumber(source.minSilenceSeconds, "silence.minSilenceSeconds");
  }
  for (const key of ["paddingSeconds", "keepAfterSpeechSeconds", "keepBeforeSpeechSeconds", "minSoundSeconds"] as const) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new PresetError(`silence.${key} must be zero or a positive number of seconds.`);
    }
    silence[key] = value;
  }
  if (source.trimEdges !== undefined) {
    if (typeof source.trimEdges !== "boolean") throw new PresetError("silence.trimEdges must be true or false.");
    silence.trimEdges = source.trimEdges;
  }
  return silence;
}

function normalizeTextStyle(input: unknown, label: string): TextStylePreset {
  const source = record(input, label);
  const style: TextStylePreset = {};
  if (source.fontName !== undefined) {
    if (typeof source.fontName !== "string" || !source.fontName.trim()) throw new PresetError(`${label}.fontName must be a font name.`);
    style.fontName = source.fontName.trim();
  }
  if (source.fontSize !== undefined) style.fontSize = positiveNumber(source.fontSize, `${label}.fontSize`);
  if (source.color !== undefined) style.color = hexColor(source.color, `${label}.color`);
  if (source.alignment !== undefined) {
    if (source.alignment !== "left" && source.alignment !== "center" && source.alignment !== "right") {
      throw new PresetError(`${label}.alignment must be left, center or right.`);
    }
    style.alignment = source.alignment;
  }
  if (source.shadow !== undefined) {
    if (typeof source.shadow !== "boolean") throw new PresetError(`${label}.shadow must be true or false.`);
    style.shadow = source.shadow;
  }
  if (source.outline !== undefined) {
    style.outline = source.outline === false ? false : hexColor(source.outline, `${label}.outline`);
  }
  if (source.box !== undefined) {
    if (source.box === false) {
      style.box = false;
    } else {
      const box = record(source.box, `${label}.box`);
      const normalized: Exclude<TextStylePreset["box"], false | undefined> = {};
      if (box.color !== undefined) normalized.color = hexColor(box.color, `${label}.box.color`);
      for (const key of ["opacity", "paddingX", "paddingY", "radius"] as const) {
        if (box[key] === undefined) continue;
        const limit = key === "opacity" ? 1 : Number.POSITIVE_INFINITY;
        if (typeof box[key] !== "number" || !Number.isFinite(box[key]) || box[key] < 0 || box[key] > limit) {
          throw new PresetError(
            key === "opacity" ? `${label}.box.opacity must be between 0 and 1.` : `${label}.box.${key} must be zero or more pixels.`
          );
        }
        normalized[key] = box[key];
      }
      style.box = normalized;
    }
  }
  if (source.transform !== undefined) {
    const transform = record(source.transform, `${label}.transform`);
    const normalized: NonNullable<TextStylePreset["transform"]> = {};
    for (const key of ["centerX", "centerY", "width", "height", "rotation"] as const) {
      if (transform[key] === undefined) continue;
      if (typeof transform[key] !== "number" || !Number.isFinite(transform[key])) {
        throw new PresetError(`${label}.transform.${key} must be a number.`);
      }
      normalized[key] = transform[key];
    }
    if (Object.keys(normalized).length > 0) style.transform = normalized;
  }
  return style;
}

function presetPath(id: string): string {
  return path.join(presetsDirectory(), `${id}.json`);
}

/** IDs become file names, so they are restricted to a safe slug. */
function requireId(id: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) {
    throw new PresetError(`Invalid preset id '${id}': use lowercase letters, digits and dashes.`);
  }
  return id;
}

function slugify(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PresetError(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new PresetError(`${label} must be a positive whole number.`);
  }
  return value;
}

function positiveNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new PresetError(`${label} must be a positive number.`);
  }
  return value;
}

function hexColor(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) {
    throw new PresetError(`${label} must be a colour like #FFCC00.`);
  }
  return value.toUpperCase();
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
