import assert from "node:assert/strict";
import test from "node:test";
import { findFontFile, parseFontName, parseFontNames, parseFontRegistry } from "../src/media/fonts.js";

const registry = [
  "",
  "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts",
  "    Arial (TrueType)    REG_SZ    arial.ttf",
  "    Arial Bold (TrueType)    REG_SZ    arialbd.ttf",
  "    Arial Black (TrueType)    REG_SZ    ariblk.ttf",
  "    Cambria & Cambria Math (TrueType)    REG_SZ    cambria.ttc",
  "    Segoe UI Bold Italic (TrueType)    REG_SZ    segoeuiz.ttf",
  "    Trebuchet MS (TrueType)    REG_SZ    trebuc.ttf",
  "    Caveat Regular (TrueType)    REG_SZ    C:\\Users\\someone\\AppData\\Local\\Microsoft\\Windows\\Fonts\\Caveat-Regular.ttf",
  "    Old Bitmap    REG_SZ    oldfont.fon",
  ""
].join("\r\n");

test("font names split into a family and a style", () => {
  assert.deepEqual(parseFontName("Trebuchet MS"), { family: "Trebuchet MS", bold: false, italic: false });
  assert.deepEqual(parseFontName("Arial Bold"), { family: "Arial", bold: true, italic: false });
  assert.deepEqual(parseFontName("Segoe UI-BoldItalic"), { family: "Segoe UI", bold: true, italic: true });
  assert.deepEqual(parseFontName("Caveat-Regular"), { family: "Caveat", bold: false, italic: false });
  // "Black" is a family of its own on Windows, not a style of Arial.
  assert.deepEqual(parseFontName("Arial Black"), { family: "Arial Black", bold: false, italic: false });
  // The default older projects carry has always been drawn as regular Arial.
  assert.deepEqual(parseFontName("Helvetica-Bold"), { family: "Arial", bold: false, italic: false });
});

test("the Windows font registry maps each requested font to its own file", () => {
  const fonts = parseFontRegistry(registry, "C:\\Windows\\Fonts");
  const file = (name: string) => findFontFile(fonts, parseFontName(name));

  assert.equal(file("Arial"), "C:\\Windows\\Fonts\\arial.ttf");
  assert.equal(file("Arial Bold"), "C:\\Windows\\Fonts\\arialbd.ttf");
  assert.equal(file("Arial Black"), "C:\\Windows\\Fonts\\ariblk.ttf");
  assert.equal(file("trebuchet ms"), "C:\\Windows\\Fonts\\trebuc.ttf");
  // Two faces registered under one name share a collection file.
  assert.equal(file("Cambria Math"), "C:\\Windows\\Fonts\\cambria.ttc");
  // A font installed for one user is stored by full path, and may only exist as "Regular".
  assert.match(file("Caveat") ?? "", /Caveat-Regular\.ttf$/);
  // A style that is not installed falls back to the family's regular face.
  assert.equal(file("Trebuchet MS Bold"), "C:\\Windows\\Fonts\\trebuc.ttf");
  assert.equal(file("Segoe UI Bold Italic"), "C:\\Windows\\Fonts\\segoeuiz.ttf");

  assert.equal(file("Not Installed"), undefined);
  // Bitmap fonts cannot be drawn by FFmpeg.
  assert.equal(file("Old Bitmap"), undefined);
});

test("the font list names faces the way Windows shows them", () => {
  const names = parseFontNames(registry, "C:\\Windows\\Fonts");
  assert.ok(names.includes("Arial Bold") && names.includes("Cambria Math"));
  assert.equal(names.includes("Old Bitmap"), false, "a font FFmpeg cannot draw is not offered");
  // Every listed name finds its own file when used as a fontName.
  const fonts = parseFontRegistry(registry, "C:\\Windows\\Fonts");
  for (const name of names) assert.ok(findFontFile(fonts, parseFontName(name)), name);
});
