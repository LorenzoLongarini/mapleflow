import fs from "node:fs/promises";
import path from "node:path";
import { projectConstants } from "./constants.js";
import { pathExists } from "./files.js";
import type { MediaManifest, ProjectPackageContents, Timeline } from "./types.js";
import { createMediaManifest, createTimeline } from "./types.js";

export interface ProjectPackageSnapshot {
  timeline: Timeline;
  manifest?: MediaManifest;
  generationLog?: unknown;
  thumbnail?: Buffer;
  chatSessionFiles?: Array<{ name: string; data: Buffer | string }>;
}

export interface ProjectPackageRecoveryInfo {
  available: boolean;
  updatedAt?: string;
  files: string[];
}

export async function readProjectPackage(packagePath: string): Promise<ProjectPackageContents> {
  const timeline = createTimeline(await readJson<Timeline>(path.join(packagePath, projectConstants.timelineFilename)));
  const manifest = await readOptionalJson<MediaManifest>(path.join(packagePath, projectConstants.manifestFilename));
  const generationLog = await readOptionalJson<unknown>(path.join(packagePath, projectConstants.generationLogFilename));
  return {
    timeline,
    manifest: manifest ? createMediaManifest(manifest) : undefined,
    generationLog
  };
}

export async function writeProjectPackage(
  snapshot: ProjectPackageSnapshot,
  packagePath: string,
  sourcePath?: string
): Promise<void> {
  if (sourcePath && samePath(sourcePath, packagePath)) {
    await createPackageDirectory(packagePath);
    await writeRecoverySnapshot(packagePath);
    await writeProjectPackageContents(snapshot, packagePath, sourcePath);
    return;
  }

  await writeProjectPackageStaged(snapshot, packagePath, sourcePath);
}

async function writeProjectPackageContents(
  snapshot: ProjectPackageSnapshot,
  packagePath: string,
  sourcePath?: string
): Promise<void> {
  await createPackageDirectory(packagePath);
  await writeJson(path.join(packagePath, projectConstants.timelineFilename), timelineForDisk(snapshot.timeline));
  if (snapshot.manifest) {
    await writeJson(path.join(packagePath, projectConstants.manifestFilename), snapshot.manifest);
  }
  if (snapshot.generationLog !== undefined) {
    await writeJson(path.join(packagePath, projectConstants.generationLogFilename), snapshot.generationLog);
  }

  if (snapshot.thumbnail) {
    await fs.writeFile(path.join(packagePath, projectConstants.thumbnailFilename), snapshot.thumbnail);
  } else {
    await copyPreservedFile(projectConstants.thumbnailFilename, sourcePath, packagePath);
  }

  await writeChatDirectory(packagePath, snapshot.chatSessionFiles ?? []);
  await copyMediaDirectoryIfNeeded(sourcePath, packagePath);
}

async function writeProjectPackageStaged(
  snapshot: ProjectPackageSnapshot,
  packagePath: string,
  sourcePath?: string
): Promise<void> {
  const destination = path.resolve(packagePath);
  const parent = path.dirname(destination);
  const base = path.basename(destination);
  const stamp = `${process.pid}.${Date.now()}`;
  const stagingPath = path.join(parent, `.${base}.staging-${stamp}`);
  const previousPath = path.join(parent, `.${base}.previous-${stamp}`);
  let movedExisting = false;

  await fs.mkdir(parent, { recursive: true });
  try {
    await writeProjectPackageContents(snapshot, stagingPath, sourcePath);
    if (await pathExists(destination)) {
      await fs.rm(previousPath, { recursive: true, force: true });
      await fs.rename(destination, previousPath);
      movedExisting = true;
    }
    await fs.rename(stagingPath, destination);
    await fs.rm(previousPath, { recursive: true, force: true }).catch(() => {});
  } catch (error) {
    await fs.rm(stagingPath, { recursive: true, force: true }).catch(() => {});
    if (movedExisting && !(await pathExists(destination)) && await pathExists(previousPath)) {
      await fs.rename(previousPath, destination).catch(() => {});
    }
    throw error;
  }
}

export async function getProjectPackageRecoveryInfo(packagePath: string | undefined): Promise<ProjectPackageRecoveryInfo> {
  if (!packagePath) return { available: false, files: [] };
  const recoveryPath = recoveryDirectory(packagePath);
  const files: string[] = [];
  let latest = 0;
  for (const name of recoveryFileNames()) {
    const filePath = path.join(recoveryPath, name);
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile()) {
        files.push(name);
        latest = Math.max(latest, stat.mtimeMs);
      }
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  return {
    available: files.includes(projectConstants.timelineFilename),
    files,
    ...(latest > 0 ? { updatedAt: new Date(latest).toISOString() } : {})
  };
}

export async function restoreProjectPackageRecovery(packagePath: string): Promise<ProjectPackageRecoveryInfo> {
  const info = await getProjectPackageRecoveryInfo(packagePath);
  if (!info.available) throw new Error("No recovery snapshot is available for this project.");
  const recoveryPath = recoveryDirectory(packagePath);
  for (const name of recoveryFileNames()) {
    const backup = path.join(recoveryPath, name);
    const destination = path.join(packagePath, name);
    try {
      await fs.copyFile(backup, destination);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      if (name !== projectConstants.timelineFilename) {
        await fs.rm(destination, { force: true }).catch(() => {});
      }
    }
  }
  return getProjectPackageRecoveryInfo(packagePath);
}

function timelineForDisk(timeline: Timeline): Omit<Timeline, "tracks"> & { tracks: Array<Omit<Timeline["tracks"][number], "displayHeight">> } {
  return {
    ...timeline,
    tracks: timeline.tracks.map(({ displayHeight: _displayHeight, ...track }) => track)
  };
}

export function isMapleFlowPackage(filePath: string): boolean {
  return path.extname(filePath).slice(1).toLowerCase() === projectConstants.fileExtension;
}

async function readJson<T>(filePath: string): Promise<T> {
  const data = await fs.readFile(filePath, "utf8");
  return JSON.parse(data) as T;
}

async function readOptionalJson<T>(filePath: string): Promise<T | undefined> {
  try {
    return await readJson<T>(filePath);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeRecoverySnapshot(packagePath: string): Promise<void> {
  const recoveryPath = recoveryDirectory(packagePath);
  await fs.mkdir(recoveryPath, { recursive: true });
  let copied = false;
  for (const name of recoveryFileNames()) {
    const source = path.join(packagePath, name);
    const destination = path.join(recoveryPath, name);
    try {
      await fs.copyFile(source, destination);
      copied = true;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      await fs.rm(destination, { force: true }).catch(() => {});
    }
  }
  if (!copied) {
    await fs.rm(recoveryPath, { recursive: true, force: true }).catch(() => {});
  }
}

function recoveryDirectory(packagePath: string): string {
  return path.join(packagePath, projectConstants.recoveryDirectoryName);
}

function recoveryFileNames(): string[] {
  return [
    projectConstants.timelineFilename,
    projectConstants.manifestFilename,
    projectConstants.generationLogFilename,
    projectConstants.thumbnailFilename
  ];
}

async function createPackageDirectory(packagePath: string): Promise<void> {
  try {
    const stat = await fs.stat(packagePath);
    if (stat.isDirectory()) return;
    await fs.rm(packagePath);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  await fs.mkdir(packagePath, { recursive: true });
}

async function writeChatDirectory(
  packagePath: string,
  files: Array<{ name: string; data: Buffer | string }>
): Promise<void> {
  const chatPath = path.join(packagePath, projectConstants.chatDirectoryName);
  await fs.rm(chatPath, { recursive: true, force: true });
  await fs.mkdir(chatPath, { recursive: true });
  for (const file of files) {
    await fs.writeFile(path.join(chatPath, file.name), file.data);
  }
}

async function copyPreservedFile(name: string, sourcePath: string | undefined, packagePath: string): Promise<void> {
  if (!sourcePath || samePath(sourcePath, packagePath)) return;
  const source = path.join(sourcePath, name);
  const destination = path.join(packagePath, name);
  try {
    await fs.copyFile(source, destination);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

async function copyMediaDirectoryIfNeeded(sourcePath: string | undefined, packagePath: string): Promise<void> {
  if (!sourcePath || samePath(sourcePath, packagePath)) return;
  const source = path.join(sourcePath, projectConstants.mediaDirectoryName);
  const destination = path.join(packagePath, projectConstants.mediaDirectoryName);
  try {
    await fs.rm(destination, { recursive: true, force: true });
    await fs.cp(source, destination, { recursive: true });
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

function samePath(lhs: string, rhs: string): boolean {
  return path.resolve(lhs).toLowerCase() === path.resolve(rhs).toLowerCase();
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
