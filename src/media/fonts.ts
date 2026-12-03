import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface FontRequest {
  family: string;
  bold: boolean;
  italic: boolean;
}

/**
 * Splits a text style's font name into a family and a style. "Helvetica-Bold"
 * is the name every project carried by default; Windows has no Helvetica and
 * it has always been drawn as regular Arial, so it stays that way.
 */
export function parseFontName(fontName: string): FontRequest {
  const name = fontName.trim();
  if (/^helvetica(?:[- ]?bold)?$/i.test(name)) return { family: "Arial", bold: false, italic: false };
  const style = name.match(/[- ](bold ?italic|bold|italic|regular)$/i);
  if (!style) return { family: name, bold: false, italic: false };
  return {
    family: name.slice(0, style.index).trim(),
    bold: /bold/i.test(style[1]),
    italic: /italic/i.test(style[1])
  };
}

/**
 * Reads the output of `reg query` on a Windows Fonts key into a map from the
 * registered face name ("arial bold") to its file. System fonts are stored by
 * file name, fonts installed for one user by full path.
 */
export function parseFontRegistry(output: string, fontsDirectory: string): Map<string, string> {
  const fonts = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s+(.+?)\s+REG_SZ\s+(.+?)\s*$/);
    if (!match) continue;
    const file = path.isAbsolute(match[2]) ? match[2] : path.join(fontsDirectory, match[2]);
    if (!/\.(ttf|otf|ttc)$/i.test(file)) continue;
    // "Cambria & Cambria Math (TrueType)" registers two faces in one file.
    for (const face of match[1].replace(/\s*\((?:TrueType|OpenType)\)\s*$/i, "").split(" & ")) {
      const key = faceKey(face);
      if (key && !fonts.has(key)) fonts.set(key, file);
    }
  }
  return fonts;
}

/** The file for a font request among the registered faces, or undefined. */
export function findFontFile(fonts: Map<string, string>, request: FontRequest): string | undefined {
  const family = faceKey(request.family);
  const style = `${request.bold ? "bold" : ""}${request.italic ? "italic" : ""}`;
  const candidates = style
    ? [`${family}${style}`, family, `${family}regular`]
    : [family, `${family}regular`];
  for (const candidate of candidates) {
    const file = fonts.get(candidate);
    if (file) return file;
  }
  return undefined;
}

function faceKey(face: string): string {
  return face.toLowerCase().replace(/[^a-z0-9]/g, "");
}

let installedFonts: Promise<Map<string, string>> | undefined;

function readInstalledFonts(): Promise<Map<string, string>> {
  installedFonts ??= (async () => {
    const fontsDirectory = path.join(process.env.SystemRoot ?? "C:/Windows", "Fonts");
    const fonts = new Map<string, string>();
    // Per-user fonts first: a font the user installed is one they chose.
    for (const hive of ["HKCU", "HKLM"]) {
      try {
        const { stdout } = await execFileAsync(
          "reg.exe",
          ["query", `${hive}\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts`],
          { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }
        );
        for (const [face, file] of parseFontRegistry(stdout, fontsDirectory)) {
          if (!fonts.has(face)) fonts.set(face, file);
        }
      } catch {
        // A missing key only means no fonts are registered there.
      }
    }
    return fonts;
  })();
  return installedFonts;
}

/**
 * The font file FFmpeg should draw a text style with on Windows: the requested
 * font when it is installed, otherwise the fonts the editor preview falls back
 * to, in the same order. Undefined on other systems, where FFmpeg resolves
 * names through fontconfig.
 */
export async function resolveFontFile(fontName: string | undefined): Promise<string | undefined> {
  if (process.platform !== "win32") return undefined;
  const fonts = await readInstalledFonts();
  const requests: FontRequest[] = [
    ...(fontName ? [parseFontName(fontName)] : []),
    { family: "Segoe UI", bold: false, italic: false },
    { family: "Arial", bold: false, italic: false }
  ];
  for (const request of requests) {
    const file = findFontFile(fonts, request);
    if (file && existsSync(file)) return file;
  }
  return undefined;
}
