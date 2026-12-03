import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { projectConstants } from "../../core/constants.js";
import { ToolError } from "../../core/errors.js";
import { pathExists, removeTempDirectory } from "../../core/files.js";
import type { MediaManifestEntry } from "../../core/types.js";
import { encodePngSequence, encodeVideoPreviewProxy } from "../../media/ffmpeg/proxies.js";
import { inspectMediaFile } from "../../media/ffprobe.js";
import { optionalNumber, stringValue } from "./args.js";
import type { SessionContext } from "./context.js";

// Project media can be relinked or removed while the app is open; avoid libvips
// retaining Windows file handles after an animation proxy has been generated.
sharp.cache({ files: 0 });

export async function attachLottieProxy(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const mediaRef = stringValue(args.mediaRef, "mediaRef");
  if (!ctx.projectPath) throw new ToolError("attach_lottie_proxy requires an opened project path.");
  const asset = ctx.asset(mediaRef);
  if (asset.type === "image" && asset.animated && args.frames === undefined) {
    return attachAnimatedImageProxy(ctx, mediaRef, asset);
  }
  const fps = Math.max(1, Math.min(60, optionalNumber(args.fps, "fps") ?? 30));
  const frames = args.frames;
  if (!Array.isArray(frames) || frames.length === 0) throw new ToolError("frames must be a non-empty array of base64 PNG strings");
  if (frames.length > 450) throw new ToolError("frames exceeds the 450 frame limit");
  if (asset.type !== "lottie" && !(asset.type === "image" && asset.animated)) {
    throw new ToolError("Animation proxies only apply to Lottie or animated image media.");
  }
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-lottie-proxy-"));
  try {
    for (const [index, frame] of frames.entries()) {
      if (typeof frame !== "string" || frame.length === 0 || frame.length > 12_000_000) {
        throw new ToolError(`frames[${index}] must be a base64 PNG under 12 MB`);
      }
      await fs.writeFile(path.join(tmpDir, `frame-${String(index + 1).padStart(4, "0")}.png`), Buffer.from(frame, "base64"));
    }
    const mediaDir = path.join(ctx.projectPath, projectConstants.mediaDirectoryName);
    await fs.mkdir(mediaDir, { recursive: true });
    const filename = `proxy-${mediaRef.slice(0, 8)}.mov`;
    await encodePngSequence(tmpDir, fps, path.join(mediaDir, filename));
    return ctx.edit("Attach Sticker Proxy", () => {
      const manifest = structuredClone(ctx.manifest);
      const entry = manifest.entries.find((candidate) => candidate.id === mediaRef);
      if (!entry) throw new ToolError(`Media asset not found: ${mediaRef}`);
      entry.proxyRelativePath = `${projectConstants.mediaDirectoryName}/${filename}`;
      ctx.replaceManifest(manifest);
      return { mediaRef, proxyRelativePath: entry.proxyRelativePath, frameCount: frames.length };
    });
  } finally {
    await removeTempDirectory(tmpDir);
  }
}

async function attachAnimatedImageProxy(ctx: SessionContext, mediaRef: string, asset: MediaManifestEntry): Promise<Record<string, unknown>> {
  const filePath = ctx.resolveMediaPath(asset.source);
  if (!filePath || !(await pathExists(filePath))) throw new ToolError(`Animated media file not found: ${asset.name}`);
  const metadata = await sharp(filePath).metadata();
  const sourcePages = Math.max(1, metadata.pages ?? asset.animationFrameCount ?? 1);
  const pages = Math.min(450, sourcePages);
  const pageHeight = metadata.pageHeight ?? metadata.height;
  if (!metadata.width || !pageHeight || pages < 2) throw new ToolError("The WebP does not contain decodable animation frames.");

  const decoded = await sharp(filePath, { pages })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const width = decoded.info.width;
  const height = pageHeight;
  const channels = decoded.info.channels;
  const frameBytes = width * height * channels;
  if (decoded.data.length < frameBytes * pages) throw new ToolError("Animated WebP frame data is incomplete.");

  const delays = Array.isArray(metadata.delay) && metadata.delay.length >= pages
    ? metadata.delay.slice(0, pages).map((delay) => Math.max(1, delay))
    : Array.from({ length: pages }, () => Math.max(1, Math.round((asset.duration * 1000) / pages)));
  const durationSeconds = Math.max(0.001, delays.reduce((sum, delay) => sum + delay, 0) / 1000);
  const exactFps = 1000 / delays.reduce((value, delay) => greatestCommonDivisor(value, delay));
  const fps = Math.max(1, Math.min(60, exactFps, Math.floor(450 / durationSeconds) || 1));
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-webp-proxy-"));
  try {
    let outputIndex = 1;
    for (let page = 0; page < pages && outputIndex <= 450; page += 1) {
      const rawFrame = decoded.data.subarray(page * frameBytes, (page + 1) * frameBytes);
      const png = await sharp(rawFrame, { raw: { width, height, channels } }).png().toBuffer();
      const repeats = Math.max(1, Math.round((delays[page] * fps) / 1000));
      for (let repeat = 0; repeat < repeats && outputIndex <= 450; repeat += 1) {
        await fs.writeFile(path.join(tmpDir, `frame-${String(outputIndex).padStart(4, "0")}.png`), png);
        outputIndex += 1;
      }
    }
    const frameCount = outputIndex - 1;
    const mediaDir = path.join(ctx.projectPath!, projectConstants.mediaDirectoryName);
    await fs.mkdir(mediaDir, { recursive: true });
    const filename = `proxy-${mediaRef.slice(0, 8)}.mov`;
    await encodePngSequence(tmpDir, fps, path.join(mediaDir, filename));
    return ctx.edit("Attach Animated WebP Proxy", () => {
      const manifest = structuredClone(ctx.manifest);
      const entry = manifest.entries.find((candidate) => candidate.id === mediaRef);
      if (!entry) throw new ToolError(`Media asset not found: ${mediaRef}`);
      entry.proxyRelativePath = `${projectConstants.mediaDirectoryName}/${filename}`;
      ctx.replaceManifest(manifest);
      return { mediaRef, proxyRelativePath: entry.proxyRelativePath, frameCount, fps };
    });
  } finally {
    await removeTempDirectory(tmpDir);
  }
}

/** Proxy encodes in progress, by asset: a second request joins the first. */
const videoProxyJobs = new Map<string, Promise<Record<string, unknown>>>();

export function attachVideoPreviewProxy(ctx: SessionContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const mediaRef = stringValue(args.mediaRef, "mediaRef");
  const key = `${ctx.projectPath ?? ""}\u0000${mediaRef}`;
  const running = videoProxyJobs.get(key);
  if (running) return running;
  const job = createVideoPreviewProxy(ctx, mediaRef).finally(() => videoProxyJobs.delete(key));
  videoProxyJobs.set(key, job);
  return job;
}

async function createVideoPreviewProxy(ctx: SessionContext, mediaRef: string): Promise<Record<string, unknown>> {
  if (!ctx.projectPath) throw new ToolError("attach_video_preview_proxy requires an opened project path.");
  const asset = ctx.asset(mediaRef);
  if (asset.type !== "video") throw new ToolError("Editing proxies only apply to video media.");
  if (asset.proxyRelativePath) {
    const existing = path.join(ctx.projectPath, asset.proxyRelativePath);
    if (existsSync(existing)) return { mediaRef, proxyRelativePath: asset.proxyRelativePath, reused: true };
  }
  const sourcePath = ctx.resolveMediaPath(asset.source);
  if (!sourcePath || !existsSync(sourcePath)) throw new ToolError(`Video media file not found: ${asset.name}`);
  const metadata = await inspectMediaFile(sourcePath, "video");
  if (metadata.hasAlpha) {
    return { mediaRef, skipped: true, reason: "Alpha video keeps its original stream in the preview." };
  }
  const mediaDir = path.join(ctx.projectPath, projectConstants.mediaDirectoryName);
  await fs.mkdir(mediaDir, { recursive: true });
  const filename = `preview-${mediaRef.slice(0, 8)}.mp4`;
  const outputPath = path.join(mediaDir, filename);
  const temporaryPath = path.join(mediaDir, `.${filename}.${crypto.randomUUID().slice(0, 8)}.tmp.mp4`);
  try {
    await encodeVideoPreviewProxy(sourcePath, temporaryPath, metadata.duration ?? asset.duration);
    await fs.rm(outputPath, { force: true });
    await fs.rename(temporaryPath, outputPath);
  } finally {
    await fs.rm(temporaryPath, { force: true }).catch(() => {});
  }
  const currentSourcePath = ctx.resolveMediaPath(ctx.asset(mediaRef).source);
  if (!currentSourcePath || path.resolve(currentSourcePath).toLowerCase() !== path.resolve(sourcePath).toLowerCase()) {
    await fs.rm(outputPath, { force: true }).catch(() => {});
    return { mediaRef, skipped: true, reason: "The media was relinked while its preview was being prepared." };
  }
  return ctx.edit("Attach Video Preview Proxy", () => {
    const manifest = structuredClone(ctx.manifest);
    const entry = manifest.entries.find((candidate) => candidate.id === mediaRef);
    if (!entry) throw new ToolError(`Media asset not found: ${mediaRef}`);
    entry.proxyRelativePath = `${projectConstants.mediaDirectoryName}/${filename}`;
    ctx.replaceManifest(manifest);
    return {
      mediaRef,
      proxyRelativePath: entry.proxyRelativePath,
      width: metadata.sourceWidth,
      height: metadata.sourceHeight
    };
  });
}

function greatestCommonDivisor(a: number, b: number): number {
  let left = Math.max(1, Math.round(Math.abs(a)));
  let right = Math.max(1, Math.round(Math.abs(b)));
  while (right !== 0) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  return left;
}
