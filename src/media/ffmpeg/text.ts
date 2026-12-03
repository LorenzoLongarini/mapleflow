import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Clip, Rgba, TextStyle, Timeline } from "../../core/types.js";
import { ffmpegBinary } from "../binaries.js";
import { parseFontName, resolveFontFile } from "../fonts.js";
import { round } from "./run.js";

const execFileAsync = promisify(execFile);

let drawtextSupport: Promise<boolean> | undefined;

function ffmpegSupportsDrawtext(): Promise<boolean> {
  drawtextSupport ??= execFileAsync(ffmpegBinary(), ["-hide_banner", "-filters"], { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
    .then(({ stdout }) => / drawtext /.test(stdout))
    .catch(() => false);
  return drawtextSupport;
}

/**
 * Build the filter fragment that renders a text clip onto the incoming
 * frames. Prefers drawtext; when the bundled FFmpeg lacks it (e.g. Linux
 * static builds without harfbuzz) it falls back to libass. The ass filter
 * paints RGB but leaves alpha untouched, so the same dialogue is rendered a
 * second time in white and merged back in as the alpha matte.
 */
export async function textLayerFilter(
  timeline: Timeline,
  clip: Clip,
  opacity: number,
  dir: string,
  tag: string,
  durationSeconds: number,
  fontBoost = 1
): Promise<string> {
  if (await ffmpegSupportsDrawtext()) {
    // An inline text= value is unescaped by the filtergraph parser, then by
    // the option parser, then scanned for %{...} expansions: an apostrophe
    // broke the graph, a percent sign blanked the caption and a backslash
    // vanished. Reading the caption from a file with expansion off draws it
    // exactly as typed.
    const textPath = path.join(dir, `text-${tag}.txt`);
    await fs.writeFile(textPath, clip.textContent || " ", "utf8");
    return textDrawFilter(timeline, clip, opacity, textPath, await drawtextFontOption(clip.textStyle), fontBoost);
  }
  const label = `t${tag.replace(/[^a-zA-Z0-9]/g, "")}`.slice(0, 40);
  const colorPath = path.join(dir, `text-${tag}.ass`);
  const mattePath = path.join(dir, `text-${tag}-matte.ass`);
  await writeTextAssFile(colorPath, timeline, clip, opacity, durationSeconds, false, fontBoost);
  await writeTextAssFile(mattePath, timeline, clip, opacity, durationSeconds, true, fontBoost);
  return [
    `format=rgba,split=2[${label}a][${label}b];`,
    `[${label}a]ass=filename=${quoteFilterPath(colorPath)}[${label}c];`,
    `[${label}b]ass=filename=${quoteFilterPath(mattePath)},format=gray[${label}d];`,
    `[${label}c][${label}d]alphamerge`
  ].join("");
}

async function writeTextAssFile(
  filePath: string,
  timeline: Timeline,
  clip: Clip,
  opacity: number,
  durationSeconds: number,
  monochrome: boolean,
  fontBoost = 1
): Promise<void> {
  const style = clip.textStyle;
  // Monochrome variant: same geometry/alphas but every colour is white, so
  // the rendered luminance doubles as the text layer's alpha matte.
  const paint = (color: Rgba, mul: number) => assColor(monochrome ? { ...color, r: 1, g: 1, b: 1 } : color, mul);
  const fontSize = Math.max(8, Math.round((style?.fontSize ?? Math.round(timeline.height / 12)) * (style?.fontScale ?? 1) * fontBoost));
  const alignmentName = style?.alignment ?? "center";
  const alignment = alignmentName === "left" ? 4 : alignmentName === "right" ? 6 : 5;
  const margin = Math.round(timeline.width * 0.05);
  const primary = paint(style?.color ?? { r: 1, g: 1, b: 1, a: 1 }, 1);
  const shadowEnabled = Boolean(style?.shadow?.enabled);
  const shadowColor = paint(style?.shadow?.color ?? { r: 0, g: 0, b: 0, a: 0.6 }, opacity);
  const backgroundBox = Boolean(style?.background?.enabled);
  const outline = style?.border?.enabled ? 2 : 0;
  const outlineColor = backgroundBox && style?.background
    ? paint(style.background.color, opacity)
    : paint(style?.border?.color ?? { r: 0, g: 0, b: 0, a: 1 }, opacity);
  const borderStyle = backgroundBox ? 3 : 1;
  const shadowDepth = shadowEnabled && style?.shadow ? Math.max(1, Math.abs(Math.round(style.shadow.offsetY || 2))) : 0;
  const bold = /bold|black|heavy/i.test(style?.fontName ?? "") ? -1 : 0;
  const fontName = (style?.fontName ?? "Arial").replace(/-(bold|regular|light|medium|italic)$/i, "");
  const text = String(clip.textContent ?? "")
    .replace(/\r?\n/g, "\\N")
    .replace(/[{}]/g, "");
  const end = formatAssTime(Math.max(durationSeconds, 1 / Math.max(1, timeline.fps)));
  const lines = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${timeline.width}`,
    `PlayResY: ${timeline.height}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: P,${fontName},${fontSize},${primary},${primary},${outlineColor},${shadowColor},${bold},0,0,0,100,100,0,0,${borderStyle},${outline},${shadowDepth},${alignment},${margin},${margin},0,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Text",
    `Dialogue: 0,0:00:00.00,${end},P,,0,0,0,${text}`
  ];
  await fs.writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
}

function assColor(color: Rgba, opacityMul: number): string {
  const channel = (value: number) => {
    const scaled = value <= 1 ? value * 255 : value;
    return Math.max(0, Math.min(255, Math.round(scaled))).toString(16).padStart(2, "0").toUpperCase();
  };
  const alpha = Math.max(0, Math.min(1, (color.a ?? 1) * opacityMul));
  const alphaByte = Math.round((1 - alpha) * 255).toString(16).padStart(2, "0").toUpperCase();
  return `&H${alphaByte}${channel(color.b)}${channel(color.g)}${channel(color.r)}`;
}

function formatAssTime(seconds: number): string {
  const total = Math.max(0, seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const wholeSeconds = Math.floor(total % 60);
  const centiseconds = Math.min(99, Math.round((total - Math.floor(total)) * 100));
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(wholeSeconds).padStart(2, "0")}.${String(centiseconds).padStart(2, "0")}`;
}

function textDrawFilter(timeline: Timeline, clip: Clip, opacity: number, textPath: string, font: string, fontBoost = 1): string {
  const style = clip.textStyle;
  const fontSize = Math.max(8, Math.round((style?.fontSize ?? Math.round(timeline.height / 12)) * (style?.fontScale ?? 1) * fontBoost));
  const fontColor = rgbaToFfmpeg(style?.color ?? { r: 1, g: 1, b: 1, a: 1 }, 1);
  const shadow = style?.shadow?.enabled
    ? [
        ":shadowcolor=",
        rgbaToFfmpeg(style.shadow.color, opacity),
        ":shadowx=",
        String(Math.round(style.shadow.offsetX)),
        ":shadowy=",
        String(Math.round(style.shadow.offsetY))
      ].join("")
    : "";
  const background = style?.background?.enabled
    ? `:box=1:boxcolor=${rgbaToFfmpeg(style.background.color, opacity)}`
    : "";
  const border = style?.border?.enabled
    ? `:borderw=2:bordercolor=${rgbaToFfmpeg(style.border.color, opacity)}`
    : "";
  const alignment = style?.alignment ?? "center";
  const x = alignment === "left" ? "w*0.05" : alignment === "right" ? "w-text_w-w*0.05" : "(w-text_w)/2";
  return [
    "format=rgba",
    `drawtext=textfile=${quoteFilterPath(textPath)}:expansion=none${font}:fontcolor=${fontColor}:fontsize=${fontSize}:x=${x}:y=(h-text_h)/2${shadow}${background}${border}`
  ].join(",");
}

function rgbaToFfmpeg(color: Rgba, opacity = 1): string {
  const r = byteColor(color.r);
  const g = byteColor(color.g);
  const b = byteColor(color.b);
  const a = round(Math.max(0, Math.min(1, color.a * opacity)));
  return `#${r}${g}${b}@${a}`;
}

/**
 * On Windows the font is passed as a file: the bundled FFmpeg has no usable
 * fontconfig setup there, so a font name alone would not be found.
 */
async function drawtextFontOption(style?: TextStyle): Promise<string> {
  const fontFile = await resolveFontFile(style?.fontName);
  if (fontFile) return `:fontfile=${quoteFilterPath(fontFile)}`;
  if (style?.fontName) return `:font=${quoteFilterValue(parseFontName(style.fontName).family)}`;
  return "";
}

/**
 * Quote a filter option value. It is parsed twice: the option parser needs
 * `\`, `:` and `'` escaped, and the filtergraph parser needs the result in
 * single quotes, where an apostrophe can only be written by closing the
 * quote, escaping it and reopening.
 */
function quoteFilterValue(value: string): string {
  const optionLevel = value
    .replaceAll("\\", "\\\\")
    .replaceAll(":", "\\:")
    .replaceAll("'", "\\'");
  return `'${optionLevel.replaceAll("'", "'\\''")}'`;
}

function quoteFilterPath(filePath: string): string {
  return quoteFilterValue(filePath.replaceAll("\\", "/"));
}

function byteColor(value: number): string {
  const scaled = value <= 1 ? value * 255 : value;
  return Math.max(0, Math.min(255, Math.round(scaled))).toString(16).padStart(2, "0");
}
