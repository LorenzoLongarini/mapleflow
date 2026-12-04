import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Clip, Rgba, TextStyle, Timeline } from "../../core/types.js";
import { ffmpegBinary } from "../binaries.js";
import { parseFontName, resolveFontFile } from "../fonts.js";
import { round } from "./run.js";

const execFileAsync = promisify(execFile);

/**
 * What the FFmpeg in use can do with drawtext: nothing, the basics, or also
 * placing text by the font's line metrics (FFmpeg 6.1 and later).
 */
type DrawtextSupport = "none" | "basic" | "font-metrics";

let drawtextSupport: Promise<DrawtextSupport> | undefined;

async function ffmpegSupportsDrawtext(): Promise<boolean> {
  drawtextSupport ??= execFileAsync(ffmpegBinary(), ["-hide_banner", "-h", "filter=drawtext"], { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 })
    .then(({ stdout }): DrawtextSupport => {
      if (!/\bfontsize\b/.test(stdout)) return "none";
      return /\by_align\b/.test(stdout) ? "font-metrics" : "basic";
    })
    .catch((): DrawtextSupport => "none");
  return (await drawtextSupport) !== "none";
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
  const label = `t${tag.replace(/[^a-zA-Z0-9]/g, "")}`.slice(0, 40);
  if (await ffmpegSupportsDrawtext()) {
    // An inline text= value is unescaped by the filtergraph parser, then by
    // the option parser, then scanned for %{...} expansions: an apostrophe
    // broke the graph, a percent sign blanked the caption and a backslash
    // vanished. Reading the caption from a file with expansion off draws it
    // exactly as typed.
    const textPath = path.join(dir, `text-${tag}.txt`);
    await fs.writeFile(textPath, clip.textContent || " ", "utf8");
    return textDrawFilter(
      timeline,
      clip,
      opacity,
      textPath,
      await drawtextFontOption(clip.textStyle),
      fontBoost,
      label,
      (await drawtextSupport) === "font-metrics"
    );
  }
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

function textDrawFilter(
  timeline: Timeline,
  clip: Clip,
  opacity: number,
  textPath: string,
  font: string,
  fontBoost: number,
  label: string,
  fontMetrics: boolean
): string {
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
  const border = style?.border?.enabled
    ? `:borderw=2:bordercolor=${rgbaToFfmpeg(style.border.color, opacity)}`
    : "";
  const alignment = style?.alignment ?? "center";
  const x = alignment === "left" ? "w*0.05" : alignment === "right" ? "w-text_w-w*0.05" : "(w-text_w)/2";
  // Measured from the font's own line metrics, the text keeps one baseline
  // whatever its letters are. Measured from the ink, a caption with an accent
  // or a descender sat a few pixels away from its neighbours, and its box
  // changed height from one word to the next.
  const y = fontMetrics ? ":y_align=font:y=(h-text_h)/2" : ":y=(h-text_h)/2";
  const placed = `drawtext=textfile=${quoteFilterPath(textPath)}:expansion=none${font}:fontsize=${fontSize}:x=${x}${y}`;
  const text = `${placed}:fontcolor=${fontColor}${shadow}${border}`;

  const box = style?.background?.enabled ? style.background : undefined;
  const boxAlpha = box ? Math.max(0, Math.min(1, box.color.a)) : 0;
  if (!box || boxAlpha < 0.004) return `format=rgba,${text}`;

  // The box is drawn first, solid and on its own, with the text only there to
  // size it. Drawn translucent in one go with the text, FFmpeg blends it into
  // the empty canvas as if that were black: half transparent came out a
  // quarter, and darker. Alone it can be rounded and faded as a whole, and the
  // text then goes on top untouched.
  const paddingX = Math.round(box.paddingX * fontBoost);
  const paddingY = Math.round(box.paddingY * fontBoost);
  const padding = paddingX || paddingY
    ? `:boxborderw=${fontMetrics ? `${paddingY}|${paddingX}` : Math.round((paddingX + paddingY) / 2)}`
    : "";
  const steps = [
    "format=rgba",
    `${placed}:fontcolor=black@0:box=1:boxcolor=${rgbaToFfmpeg({ ...box.color, a: 1 })}${padding}`
  ];
  const radius = Math.min(box.radius * fontBoost, fontSize * 0.6 + paddingY);
  if (radius >= 1) steps.push(roundedCornersFilter(radius, label));
  if (boxAlpha < 0.999) steps.push(`colorchannelmixer=aa=${round(boxAlpha)}`);
  steps.push(text);
  return steps.join(",");
}

/**
 * drawtext only draws square boxes. Blurring the box's alpha and cutting it
 * back at half strength leaves straight edges where they were and rounds the
 * corners, without having to know where the box ended up.
 */
function roundedCornersFilter(radius: number, label: string): string {
  // The half-strength contour of a blurred corner follows a circle of about 1.86 sigma.
  const sigma = round(radius / 1.86);
  // Steep enough for an edge about a pixel and a half wide.
  const steepness = round(Math.max(2, sigma * 1.67));
  return [
    `split=2[${label}a][${label}b];`,
    `[${label}b]alphaextract,gblur=sigma=${sigma},lut=y='clip((val-128)*${steepness}+128\\,0\\,255)'[${label}c];`,
    `[${label}a][${label}c]alphamerge`
  ].join("");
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

export function quoteFilterPath(filePath: string): string {
  return quoteFilterValue(filePath.replaceAll("\\", "/"));
}

function byteColor(value: number): string {
  const scaled = value <= 1 ? value * 255 : value;
  return Math.max(0, Math.min(255, Math.round(scaled))).toString(16).padStart(2, "0");
}
