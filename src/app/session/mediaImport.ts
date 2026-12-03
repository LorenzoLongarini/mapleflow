import fs from "node:fs/promises";
import path from "node:path";
import { projectConstants } from "../../core/constants.js";
import { ToolError } from "../../core/errors.js";
import { pathExists } from "../../core/files.js";
import { defaultDuration } from "../../core/placement.js";
import type { ClipType, MediaManifestEntry } from "../../core/types.js";
import { inspectAnimatedWebpBuffer, inspectAnimatedWebpFile } from "../../media/animatedWebp.js";
import { bufferLooksLikeZip, extractDotLottieAnimation, isValidLottieJson } from "../../media/dotLottie.js";
import { inspectMediaFile } from "../../media/ffprobe.js";
import { optionalString } from "./args.js";

/**
 * Builds the manifest entry for a new asset. A local path is referenced in
 * place; bytes and URLs are written into the project's media folder first.
 */
export async function importMediaEntry(
  projectPath: string | undefined,
  source: Record<string, unknown>,
  name: string | undefined,
  folderId: string | undefined
): Promise<MediaManifestEntry> {
  const id = crypto.randomUUID();
  const sourcePath = normalizeUserPath(optionalString(source.path, "source.path"));
  const bytes = optionalString(source.bytes, "source.bytes");
  const url = optionalString(source.url, "source.url");
  const setCount = [sourcePath, bytes, url].filter(Boolean).length;
  if (setCount !== 1) throw new ToolError("source must set exactly one of 'path', 'bytes', or 'url'");

  if (!projectPath && (bytes || url)) {
    throw new ToolError("source.bytes/source.url require an opened project path so the media file can be stored.");
  }

  if (url) {
    const downloaded = await downloadMediaFromUrl(url);
    const type = clipTypeForExtension(downloaded.extension);
    if (!type) throw new ToolError(`Unsupported media type from URL: ${downloaded.extension || downloaded.mimeType || url}`);
    const mediaDir = path.join(projectPath!, projectConstants.mediaDirectoryName);
    await fs.mkdir(mediaDir, { recursive: true });
    const filename = `imported-${id.slice(0, 8)}${downloaded.extension}`;
    const destination = path.join(mediaDir, filename);
    await fs.writeFile(destination, downloaded.data);
    const metadata = await inspectMediaFile(destination, type);
    const webp = downloaded.extension.toLowerCase() === ".webp"
      ? inspectAnimatedWebpBuffer(downloaded.data)
      : undefined;
    return {
      id,
      name: name ?? downloaded.suggestedName ?? path.basename(filename, downloaded.extension),
      type,
      source: { project: { relativePath: `${projectConstants.mediaDirectoryName}/${filename}` } },
      duration: metadata.duration ?? webp?.duration ?? defaultDuration(type),
      sourceWidth: metadata.sourceWidth ?? webp?.width,
      sourceHeight: metadata.sourceHeight ?? webp?.height,
      sourceFPS: metadata.sourceFPS,
      hasAudio: metadata.hasAudio,
      animated: webp?.animated || undefined,
      animationFrameCount: webp?.frameCount,
      folderId
    };
  }

  if (sourcePath) {
    if (!(await pathExists(sourcePath))) throw new ToolError(`Media file not found: ${sourcePath}`);
    const type = clipTypeForExtension(path.extname(sourcePath));
    if (!type) throw new ToolError(`Unsupported media extension: ${path.extname(sourcePath)}`);
    const metadata = await inspectMediaFile(sourcePath, type);
    const webp = path.extname(sourcePath).toLowerCase() === ".webp"
      ? await inspectAnimatedWebpFile(sourcePath)
      : undefined;
    return {
      id,
      name: name ?? path.basename(sourcePath, path.extname(sourcePath)),
      type,
      source: { external: { absolutePath: sourcePath } },
      duration: metadata.duration ?? webp?.duration ?? defaultDuration(type),
      sourceWidth: metadata.sourceWidth ?? webp?.width,
      sourceHeight: metadata.sourceHeight ?? webp?.height,
      sourceFPS: metadata.sourceFPS,
      hasAudio: metadata.hasAudio,
      animated: webp?.animated || undefined,
      animationFrameCount: webp?.frameCount,
      folderId
    };
  }

  const mimeType = optionalString(source.mimeType, "source.mimeType") ?? "application/octet-stream";
  const ext = extensionForMime(mimeType);
  const type = clipTypeForExtension(ext);
  if (!type) throw new ToolError(`Unsupported mimeType: ${mimeType}`);
  const mediaDir = path.join(projectPath!, projectConstants.mediaDirectoryName);
  await fs.mkdir(mediaDir, { recursive: true });
  const filename = `imported-${id.slice(0, 8)}${ext}`;
  const destination = path.join(mediaDir, filename);
  let data: Uint8Array = Buffer.from(bytes!, "base64");
  // A .lottie file picked from disk is a dotLottie ZIP: extract the JSON.
  if (type === "lottie" && bufferLooksLikeZip(Buffer.from(data))) data = extractDotLottieAnimation(Buffer.from(data));
  await fs.writeFile(destination, data);
  const metadata = await inspectMediaFile(destination, type);
  const webp = ext.toLowerCase() === ".webp"
    ? inspectAnimatedWebpBuffer(Buffer.from(data))
    : undefined;
  return {
    id,
    name: name ?? path.basename(filename, ext),
    type,
    source: { project: { relativePath: `${projectConstants.mediaDirectoryName}/${filename}` } },
    duration: metadata.duration ?? webp?.duration ?? defaultDuration(type),
    sourceWidth: metadata.sourceWidth ?? webp?.width,
    sourceHeight: metadata.sourceHeight ?? webp?.height,
    sourceFPS: metadata.sourceFPS,
    hasAudio: metadata.hasAudio,
    animated: webp?.animated || undefined,
    animationFrameCount: webp?.frameCount,
    folderId
  };
}

const maxUrlImportBytes = 100 * 1024 * 1024;

async function downloadMediaFromUrl(url: string, depth = 0): Promise<{ data: Buffer; extension: string; mimeType: string; suggestedName?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ToolError(`Invalid URL: ${url}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new ToolError("Only http(s) URLs are supported for media import.");
  }
  let response: Response;
  try {
    response = await fetch(parsed, {
      redirect: "follow",
      signal: AbortSignal.timeout(60_000),
      headers: {
        // Some asset hosts (e.g. lottiefiles.com) reject non-browser clients.
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "text/html,application/json,application/octet-stream,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.8"
      }
    });
  } catch (error) {
    throw new ToolError(`Unable to download ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const blocked = response.status === 403 || response.status === 503;
    throw new ToolError(
      `Download failed for ${url}: HTTP ${response.status}.` +
      (blocked
        ? " The site blocks automated downloads: download the .lottie/.json file with your browser and import it with the Files button instead."
        : "")
    );
  }
  let buffer = await readLimitedBody(response);
  if (buffer.length === 0) throw new ToolError(`Download of ${url} returned no data.`);

  const mimeType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const head = buffer.subarray(0, 512).toString("utf8").trimStart().toLowerCase();

  // The user pasted a web page (e.g. a lottiefiles.com animation page)
  // instead of a direct asset link: scrape it for the real .lottie/.json URL.
  // Pages embed several animations (site logos, placeholders), so each
  // candidate is downloaded and validated as a real animation before use.
  if (mimeType.includes("text/html") || head.startsWith("<!doctype html") || head.startsWith("<html")) {
    if (depth >= 2) throw new ToolError("The URL points to a web page, not a media file.");
    const candidates = findLottieAssetUrlsInHtml(buffer.toString("utf8")).slice(0, 5);
    for (const candidate of candidates) {
      try {
        const nested = await downloadMediaFromUrl(candidate, depth + 1);
        if (nested.extension === ".json" && !isValidLottieJson(nested.data)) continue;
        const pageName = path.basename(parsed.pathname);
        return { ...nested, suggestedName: pageName && pageName !== "/" ? decodeUrlName(pageName) : nested.suggestedName };
      } catch {
        // Try the next candidate.
      }
    }
    throw new ToolError(
      "This URL is a web page and no valid animation asset could be extracted from it. " +
      "Download the .lottie/.json file with your browser and import it with the Files button, " +
      "or paste a direct asset link (lottie.host / assets.lottiefiles.com)."
    );
  }

  const pathnameExt = path.extname(parsed.pathname).toLowerCase();
  let extension = "";
  try {
    extension = mimeType && mimeType !== "application/octet-stream" && mimeType !== "text/plain"
      ? extensionForMime(mimeType)
      : "";
  } catch {
    extension = "";
  }
  if (!extension && clipTypeForExtension(pathnameExt)) extension = pathnameExt;
  // dotLottie (.lottie) files are ZIP archives: extract the animation JSON.
  if (pathnameExt === ".lottie" || bufferLooksLikeZip(buffer)) {
    buffer = extractDotLottieAnimation(buffer);
    extension = ".json";
  }
  if (!extension && buffer.subarray(0, 512).toString("utf8").trimStart().startsWith("{")) extension = ".json";
  const basename = path.basename(parsed.pathname, path.extname(parsed.pathname));
  return {
    data: buffer,
    extension,
    mimeType,
    suggestedName: basename && basename !== "/" ? decodeUrlName(basename) : undefined
  };
}

/**
 * Reads a response body, giving up as soon as it passes the import limit: a
 * link to a multi-gigabyte file must not be pulled into memory in full before
 * it is refused.
 */
async function readLimitedBody(response: Response): Promise<Buffer> {
  const tooLarge = () => new ToolError("The file at this URL exceeds the 100 MB URL import limit.");
  if (Number(response.headers.get("content-length") ?? 0) > maxUrlImportBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let received = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxUrlImportBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** A file name taken from a URL path; a stray "%" is not an escape sequence. */
function decodeUrlName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function findLottieAssetUrlsInHtml(html: string): string[] {
  const text = html.replaceAll("\\u002F", "/").replaceAll("\\/", "/");
  const matches = text.match(/https?:\/\/[A-Za-z0-9_\-.:/%]+\.(?:lottie|json)(?:\?[^"'\s<>\\]*)?/g) ?? [];
  return [...new Set(matches)]
    .filter((candidate) => !/manifest\.json|package\.json|\.well-known/i.test(candidate))
    .map((candidate) => ({ candidate, score: scoreLottieAssetUrl(candidate) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.candidate);
}

function scoreLottieAssetUrl(url: string): number {
  let score = 0;
  if (/\.lottie(\?|$)/i.test(url)) score += 4;
  if (/\.json(\?|$)/i.test(url)) score += 1;
  if (/lottie\.host|assets[a-z0-9-]*\.lottiefiles\.com|lottiefiles\.com\/download/i.test(url)) score += 4;
  if (/animation|\/a\/|lf20|lf30/i.test(url)) score += 1;
  // Site chrome, not the animation the user wants.
  if (/logo|brand|placeholder|loader|spinner|icon|favicon/i.test(url)) score -= 5;
  return score;
}

export function clipTypeForExtension(extensionWithDot: string): ClipType | undefined {
  const ext = extensionWithDot.toLowerCase().replace(/^\./, "");
  if (["mov", "mp4", "m4v", "webm", "mkv", "avi"].includes(ext)) return "video";
  if (["mp3", "wav", "aac", "m4a", "aiff", "aif", "aifc", "flac"].includes(ext)) return "audio";
  if (["png", "jpg", "jpeg", "tiff", "heic", "heif", "webp", "avif"].includes(ext)) return "image";
  if (["json", "lottie"].includes(ext)) return "lottie";
  return undefined;
}

function extensionForMime(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case "video/mp4":
      return ".mp4";
    case "video/quicktime":
      return ".mov";
    case "video/webm":
      return ".webm";
    case "video/x-matroska":
      return ".mkv";
    case "video/x-msvideo":
    case "video/avi":
    case "video/msvideo":
      return ".avi";
    case "video/x-m4v":
      return ".m4v";
    case "audio/mp4":
    case "audio/x-m4a":
      return ".m4a";
    case "audio/aac":
    case "audio/x-aac":
      return ".aac";
    case "audio/mpeg":
    case "audio/mp3":
      return ".mp3";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
    case "audio/vnd.wave":
      return ".wav";
    case "audio/flac":
    case "audio/x-flac":
      return ".flac";
    case "audio/aiff":
    case "audio/x-aiff":
      return ".aiff";
    case "image/png":
      return ".png";
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/heic":
      return ".heic";
    case "image/heif":
      return ".heif";
    case "image/avif":
      return ".avif";
    case "image/tiff":
    case "image/tif":
      return ".tiff";
    case "application/json":
    case "application/vnd.lottie+json":
      return ".json";
    default:
      throw new ToolError(`Unsupported mimeType: ${mimeType}`);
  }
}

export function normalizeUserPath(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let trimmed = value.trim();
  trimmed = trimmed.replace(/^(?:\\+)?["']+/, "").replace(/(?:\\+)?["']+$/, "");
  // The path is stored in the project and read back by later sessions, whose
  // working directory need not be this one.
  return trimmed && !path.isAbsolute(trimmed) ? path.resolve(trimmed) : trimmed;
}
