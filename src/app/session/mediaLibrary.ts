import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { projectConstants } from "../../core/constants.js";
import { ToolError } from "../../core/errors.js";
import { pathExists } from "../../core/files.js";
import { defaultDuration } from "../../core/placement.js";
import type { MediaManifestEntry } from "../../core/types.js";
import { inspectAnimatedWebpFile } from "../../media/animatedWebp.js";
import { inspectMediaFile } from "../../media/ffprobe.js";
import { objectValue, optionalInt, optionalString, stringArray, stringValue } from "./args.js";
import type { SessionContext } from "./context.js";
import { clipTypeForExtension, importMediaEntry, normalizeUserPath } from "./mediaImport.js";

export function getMedia(ctx: SessionContext): Record<string, unknown> {
  const manifest = ctx.store.getMediaPayload();
  return {
    ...manifest,
    entries: manifest.entries.map((entry) => {
      const resolvedPath = ctx.resolveMediaPath(entry.source);
      return {
        ...entry,
        resolvedPath,
        status: resolvedPath && existsSync(resolvedPath) ? "online" : "offline"
      };
    })
  };
}

export function searchMedia(ctx: SessionContext, args: Record<string, unknown>): Record<string, unknown> {
  const query = stringValue(args.query, "query").toLowerCase();
  const limit = optionalInt(args.limit, "limit") ?? 10;
  const mediaRef = optionalString(args.mediaRef, "mediaRef");
  const candidates = ctx.manifest.entries.filter((entry) => !mediaRef || entry.id === mediaRef);
  const hits = candidates
    .map((entry) => {
      const prompt = entry.generationInput?.prompt ?? "";
      const haystack = `${entry.name} ${entry.type} ${prompt}`.toLowerCase();
      const score = haystack.includes(query) ? 1 : tokenScore(query, haystack);
      return { entry, score };
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ entry, score }) => ({
      mediaRef: entry.id,
      name: entry.name,
      type: entry.type,
      score,
      startSeconds: 0,
      endSeconds: entry.duration
    }));
  return {
    status: "ready",
    visual: hits,
    spoken: [],
    note: "Windows port search currently matches media names, types, and generation prompts; semantic visual/spoken indexing is not implemented yet."
  };
}

export function listFolders(ctx: SessionContext): Record<string, unknown> {
  return { folders: ctx.manifest.folders };
}

export async function importMedia(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const source = objectValue(args.source, "source");
  const name = optionalString(args.name, "name");
  const folderId = optionalString(args.folderId, "folderId");
  const requireFolder = () => {
    if (folderId && !ctx.manifest.folders.some((folder) => folder.id === folderId)) {
      throw new ToolError(`folderId not found: ${folderId}`);
    }
  };
  requireFolder();
  // Probing, copying or downloading the file can take a while: do it before
  // the edit starts so other edits are not held up behind it.
  const entry = await importMediaEntry(ctx.projectPath, source, name, folderId);
  return ctx.edit("Import Media", () => {
    requireFolder();
    const manifest = structuredClone(ctx.manifest);
    manifest.entries.push(entry);
    ctx.replaceManifest(manifest);
    return { mediaRef: entry.id, name: entry.name, type: entry.type };
  });
}

export async function relinkMedia(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const mediaRef = stringValue(args.mediaRef, "mediaRef");
  const sourcePath = normalizeUserPath(stringValue(args.path, "path"));
  const name = optionalString(args.name, "name");
  if (!sourcePath) throw new ToolError("path is required.");
  if (!(await pathExists(sourcePath))) throw new ToolError(`Media file not found: ${sourcePath}`);
  const type = clipTypeForExtension(path.extname(sourcePath));
  if (!type) throw new ToolError(`Unsupported media extension: ${path.extname(sourcePath)}`);
  const metadata = await inspectMediaFile(sourcePath, type);
  const webp = type === "image" && path.extname(sourcePath).toLowerCase() === ".webp"
    ? await inspectAnimatedWebpFile(sourcePath)
    : undefined;
  return ctx.edit("Relink Media", () => {
    const manifest = structuredClone(ctx.manifest);
    const entry = manifest.entries.find((candidate) => candidate.id === mediaRef);
    if (!entry) throw new ToolError(`Media asset not found: ${mediaRef}`);
    if (entry.type !== type) throw new ToolError(`Relink type mismatch: ${entry.type} asset cannot be relinked to ${type}.`);
    entry.name = name ?? entry.name;
    entry.type = type;
    entry.source = { external: { absolutePath: sourcePath } };
    // A proxy belongs to the previous source and must never survive relink.
    delete entry.proxyRelativePath;
    entry.duration = metadata.duration ?? webp?.duration ?? entry.duration ?? defaultDuration(type);
    entry.sourceWidth = metadata.sourceWidth ?? webp?.width;
    entry.sourceHeight = metadata.sourceHeight ?? webp?.height;
    entry.sourceFPS = metadata.sourceFPS;
    entry.hasAudio = metadata.hasAudio;
    entry.animated = webp?.animated || undefined;
    entry.animationFrameCount = webp?.frameCount;
    ctx.replaceManifest(manifest);
    ctx.previewFrameCache.clear();
    return {
      mediaRef: entry.id,
      name: entry.name,
      type: entry.type,
      resolvedPath: sourcePath,
      status: "online"
    };
  });
}

export async function createFolder(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const name = stringValue(args.name, "name");
  const parentFolderId = optionalString(args.parentFolderId, "parentFolderId");
  return ctx.edit("Create Folder", () => {
    const manifest = structuredClone(ctx.manifest);
    if (parentFolderId && !manifest.folders.some((folder) => folder.id === parentFolderId)) {
      throw new ToolError(`parentFolderId not found: ${parentFolderId}`);
    }
    const folder = { id: crypto.randomUUID(), name, parentFolderId };
    manifest.folders.push(folder);
    ctx.replaceManifest(manifest);
    return folder;
  });
}

export async function moveToFolder(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const assetIds = stringArray(args.assetIds, "assetIds");
  const folderId = optionalString(args.folderId, "folderId");
  return ctx.edit("Move To Folder", () => {
    const manifest = structuredClone(ctx.manifest);
    if (folderId && !manifest.folders.some((folder) => folder.id === folderId)) throw new ToolError(`folderId not found: ${folderId}`);
    for (const id of assetIds) {
      const entry = manifest.entries.find((candidate) => candidate.id === id);
      if (!entry) throw new ToolError(`media asset not found: ${id}`);
      entry.folderId = folderId;
    }
    ctx.replaceManifest(manifest);
    return { movedAssetIds: assetIds, folderId: folderId ?? null };
  });
}

export async function renameMedia(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const mediaRef = stringValue(args.mediaRef, "mediaRef");
  const name = stringValue(args.name, "name");
  return ctx.edit("Rename Media", () => {
    const manifest = structuredClone(ctx.manifest);
    const entry = manifest.entries.find((candidate) => candidate.id === mediaRef);
    if (!entry) throw new ToolError(`Media asset not found: ${mediaRef}`);
    entry.name = name;
    ctx.replaceManifest(manifest);
    return { mediaRef, name };
  });
}

export async function renameFolder(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const folderId = stringValue(args.folderId, "folderId");
  const name = stringValue(args.name, "name");
  return ctx.edit("Rename Folder", () => {
    const manifest = structuredClone(ctx.manifest);
    const folder = manifest.folders.find((candidate) => candidate.id === folderId);
    if (!folder) throw new ToolError(`folderId not found: ${folderId}`);
    folder.name = name;
    ctx.replaceManifest(manifest);
    return { folderId, name };
  });
}

export async function deleteMedia(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const assetIds = stringArray(args.assetIds, "assetIds");
  return ctx.edit("Delete Media", () => {
    const manifest = structuredClone(ctx.manifest);
    const ids = new Set(assetIds);
    manifest.entries = manifest.entries.filter((entry) => !ids.has(entry.id));
    const timeline = structuredClone(ctx.timeline);
    for (const track of timeline.tracks) {
      track.clips = track.clips.filter((clip) => !ids.has(clip.mediaRef));
    }
    ctx.replaceManifest(manifest);
    ctx.replaceTimeline(timeline);
    return { deletedAssetIds: assetIds };
  });
}

export async function deleteFolder(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const folderIds = stringArray(args.folderIds, "folderIds");
  return ctx.edit("Delete Folder", () => {
    const manifest = structuredClone(ctx.manifest);
    const ids = new Set(folderIds);
    // A sub-folder left behind would point at a parent that no longer exists.
    for (let grew = true; grew; ) {
      grew = false;
      for (const folder of manifest.folders) {
        if (folder.parentFolderId && ids.has(folder.parentFolderId) && !ids.has(folder.id)) {
          ids.add(folder.id);
          grew = true;
        }
      }
    }
    const deletedAssetIds = manifest.entries.filter((entry) => entry.folderId && ids.has(entry.folderId)).map((entry) => entry.id);
    manifest.folders = manifest.folders.filter((folder) => !ids.has(folder.id));
    manifest.entries = manifest.entries.filter((entry) => !entry.folderId || !ids.has(entry.folderId));
    const timeline = structuredClone(ctx.timeline);
    const assetSet = new Set(deletedAssetIds);
    for (const track of timeline.tracks) track.clips = track.clips.filter((clip) => !assetSet.has(clip.mediaRef));
    ctx.replaceManifest(manifest);
    ctx.replaceTimeline(timeline);
    return { deletedFolderIds: [...ids], deletedAssetIds };
  });
}

export async function generateImage(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const prompt = stringValue(args.prompt, "prompt");
  const provider = optionalString(args.provider, "provider") ?? "gemini";
  if (provider !== "gemini") {
    throw new ToolError(`${provider} is configured for key management, but its image-generation adapter is not enabled in this build yet.`);
  }
  if (!ctx.projectPath) throw new ToolError("generate_image requires an opened project path.");
  const { generateImageWithGemini } = await import("../../media/gemini.js");
  const imageBuffer = await generateImageWithGemini(prompt);
  return ctx.edit("Generate Image", async () => {
    const id = crypto.randomUUID();
    const mediaDir = path.join(ctx.projectPath!, projectConstants.mediaDirectoryName);
    await fs.mkdir(mediaDir, { recursive: true });
    const filename = `generated-${id.slice(0, 8)}.png`;
    const destination = path.join(mediaDir, filename);
    await fs.writeFile(destination, imageBuffer);
    const entry: MediaManifestEntry = {
      id,
      name: prompt.slice(0, 40),
      type: "image",
      source: { project: { relativePath: `${projectConstants.mediaDirectoryName}/${filename}` } },
      duration: 5,
      folderId: undefined
    };
    const manifest = structuredClone(ctx.manifest);
    manifest.entries.push(entry);
    ctx.replaceManifest(manifest);
    return { mediaRef: id, name: entry.name, type: "image", prompt, provider };
  });
}

function tokenScore(query: string, haystack: string): number {
  const tokens = query.split(/\s+/).filter(Boolean);
  if (!tokens.length) return 0;
  const matches = tokens.filter((token) => haystack.includes(token)).length;
  return matches / tokens.length;
}
