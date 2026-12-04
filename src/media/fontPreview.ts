import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { removeTempDirectory } from "../core/files.js";
import { runFfmpeg } from "./ffmpeg/run.js";
import { quoteFilterPath } from "./ffmpeg/text.js";
import { resolveFontFile } from "./fonts.js";

export interface FontPreview {
  /** The sheet as a PNG file. */
  outputPath: string;
  /** Fonts drawn on the sheet, in order from the top. */
  shown: string[];
  /** Fonts that are not installed and were left out. */
  missing: string[];
}

const sheetWidth = 1600;
const rowHeight = 170;
const largestSample = 76;
const labelSize = 26;
export const maxPreviewFonts = 12;

/**
 * Draws the same sentence in several fonts, one under the other, each with its
 * name. Choosing a font from a list of names is guesswork; this is what the
 * user looks at instead.
 */
export async function renderFontPreview(fontNames: string[], sample: string, outputPath: string): Promise<FontPreview> {
  const shown: Array<{ name: string; file: string }> = [];
  const missing: string[] = [];
  for (const name of fontNames.slice(0, maxPreviewFonts)) {
    const file = await resolveFontFile(name, { fallback: false });
    if (file) shown.push({ name, file });
    else missing.push(name);
  }
  if (shown.length === 0) return { outputPath, shown: [], missing };

  const labelFont = await resolveFontFile(undefined);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-fonts-"));
  try {
    const samplePath = path.join(directory, "sample.txt");
    const line = sample.replace(/\s*\r?\n\s*/g, " ").trim() || "MapleFlow";
    await fs.writeFile(samplePath, line, "utf8");
    // A longer line is drawn smaller so that it stays on the sheet in a wide font.
    const sampleSize = Math.max(40, Math.min(largestSample, Math.round(2400 / line.length)));
    const draws: string[] = [];
    for (const [index, font] of shown.entries()) {
      const top = index * rowHeight;
      const labelPath = path.join(directory, `label-${index}.txt`);
      await fs.writeFile(labelPath, font.name, "utf8");
      if (index > 0) draws.push(`drawbox=x=0:y=${top}:w=iw:h=1:color=white@0.12:t=fill`);
      draws.push(
        `drawtext=textfile=${quoteFilterPath(labelPath)}:expansion=none${labelFont ? `:fontfile=${quoteFilterPath(labelFont)}` : ""}`
          + `:fontcolor=#9aa0a6:fontsize=${labelSize}:x=40:y=${top + 18}`
      );
      draws.push(
        `drawtext=textfile=${quoteFilterPath(samplePath)}:expansion=none:fontfile=${quoteFilterPath(font.file)}`
          + `:fontcolor=white:fontsize=${sampleSize}:x=40:y=${top + 58}`
      );
    }
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await runFfmpeg([
      "-y",
      "-f", "lavfi",
      "-i", `color=c=#17181c:s=${sheetWidth}x${shown.length * rowHeight}:d=1`,
      "-vf", draws.join(","),
      "-frames:v", "1",
      outputPath
    ], { timeoutMs: 60_000 });
  } finally {
    await removeTempDirectory(directory);
  }
  return { outputPath, shown: shown.map((font) => font.name), missing };
}
