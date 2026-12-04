export function formatFileSize(bytes) {
  const value = Number(bytes) || 0;
  return value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(value / 1024 ** 2)} MiB`;
}

export async function runConcurrent(items, concurrency, worker) {
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

export function hexFromRgba(color) {
  const channel = (value) => Math.round(clamp(value <= 1 ? value * 255 : value, 0, 255)).toString(16).padStart(2, "0");
  return `#${channel(color.r)}${channel(color.g)}${channel(color.b)}`;
}

export function roundUi(value) {
  return Number(value).toFixed(3).replace(/\.?0+$/, "");
}

/**
 * A length given in pixels of the project canvas, as CSS inside the monitor.
 * The monitor is smaller than the canvas, so text sizes, paddings and offsets
 * shrink with it; `--canvas-px` is the size of one canvas pixel on screen.
 */
export function canvasPx(value) {
  return `calc(var(--canvas-px, 1px) * ${roundUi(value)})`;
}

export function rgbaUi(value, fallback) {
  const color = value ?? fallback;
  return {
    r: Number(color.r ?? fallback.r),
    g: Number(color.g ?? fallback.g),
    b: Number(color.b ?? fallback.b),
    // The timeline leaves out an alpha of 1, so a colour without one is opaque.
    a: Number(color.a ?? (value ? 1 : fallback.a))
  };
}

export function rgbaCss(color) {
  const r = Math.round((color.r <= 1 ? color.r * 255 : color.r));
  const g = Math.round((color.g <= 1 ? color.g * 255 : color.g));
  const b = Math.round((color.b <= 1 ? color.b * 255 : color.b));
  return `rgba(${clamp(r, 0, 255)}, ${clamp(g, 0, 255)}, ${clamp(b, 0, 255)}, ${clamp(color.a, 0, 1)})`;
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function formatDuration(duration) {
  if (!Number.isFinite(duration)) return "unknown";
  return `${duration.toFixed(duration >= 10 ? 0 : 1)}s`;
}

export function formatTimecode(frame, fps) {
  const totalSeconds = Math.floor(frame / Math.max(1, fps));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const localFrame = frame % Math.max(1, fps);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}:${String(localFrame).padStart(2, "0")}`;
}

export function nameWithoutExtension(name) {
  return name.replace(/\.[^.]+$/, "") || name;
}

export function mimeTypeForFile(file) {
  const ext = file.name.toLowerCase().split(".").pop();
  const map = {
    mp4: "video/mp4",
    mov: "video/quicktime",
    m4v: "video/mp4",
    webm: "video/webm",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
    mp3: "audio/mpeg",
    wav: "audio/wav",
    aac: "audio/aac",
    m4a: "audio/mp4",
    aiff: "audio/aiff",
    aif: "audio/aiff",
    flac: "audio/flac",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    heic: "image/heic",
    heif: "image/heif",
    avif: "image/avif",
    tiff: "image/tiff",
    tif: "image/tiff",
    json: "application/json",
    lottie: "application/vnd.lottie+json"
  };
  // Prefer the extension map: browser-reported types vary by vendor
  // (audio/x-wav, video/avi, ...) while this map matches the server.
  return map[ext] ?? file.type ?? "application/octet-stream";
}

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result ?? "");
      resolve(value.includes(",") ? value.slice(value.indexOf(",") + 1) : value);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Unable to read file."));
    reader.readAsDataURL(file);
  });
}

export function normalizePathInput(value) {
  let trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  return trimmed.replace(/^(?:\\+)?["']+/, "").replace(/(?:\\+)?["']+$/, "");
}

export function basenamePath(value) {
  const parts = String(value).split(/[\\/]/);
  return parts[parts.length - 1] || value;
}

export function bytesToBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

/**
 * "Helvetica-Bold" is the font name older projects carry by default. Windows
 * has no Helvetica and the export has always drawn it as regular Arial.
 */
export function displayFontName(fontName) {
  const name = String(fontName ?? "").trim();
  return !name || /^helvetica(?:[- ]?bold)?$/i.test(name) ? "Arial" : name;
}

/**
 * Sets an element's font from a text style's font name. A trailing "Bold" or
 * "Italic" is a style of the family, not part of its name - the same reading
 * the export uses to pick the font file, so preview and export agree.
 */
export function applyFontCss(element, fontName) {
  const name = displayFontName(fontName);
  const style = name.match(/[- ](bold ?italic|bold|italic|regular)$/i);
  const family = style ? name.slice(0, style.index).trim() : name;
  element.style.fontFamily = `"${family.replaceAll('"', "")}", "Segoe UI", Arial, sans-serif`;
  element.style.fontWeight = style && /bold/i.test(style[1]) ? "700" : "400";
  element.style.fontStyle = style && /italic/i.test(style[1]) ? "italic" : "normal";
}
