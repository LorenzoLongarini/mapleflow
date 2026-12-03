#!/usr/bin/env node
// Downloads the native runtimes MapleFlow bundles but does not keep in git:
// whisper.cpp (speech-to-text) and DeepFilterNet (noise cleanup). Every file is
// checked against the SHA256SUMS tracked next to it, so a build can only ever
// ship the exact upstream binaries that were reviewed.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const vendorRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "vendor");

const runtimes = [
  {
    name: "whisper.cpp v1.9.2",
    directory: "whisper",
    url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.2/whisper-bin-x64.zip",
    archive: { sha256: "49dcc16de826f20bd53d44f947a1ae49dfa81f86cad67a64d80820cb192d674a", prefix: "Release" }
  },
  {
    name: "DeepFilterNet v0.5.6",
    directory: "deepfilternet",
    url: "https://github.com/Rikorose/DeepFilterNet/releases/download/v0.5.6/deep-filter-0.5.6-x86_64-pc-windows-msvc.exe",
    saveAs: "deep-filter.exe"
  }
];

let failed = false;
for (const runtime of runtimes) {
  try {
    await ensureRuntime(runtime);
  } catch (error) {
    failed = true;
    console.error(`FAILED   ${runtime.name}: ${error.message}`);
  }
}
process.exit(failed ? 1 : 0);

async function ensureRuntime(runtime) {
  const directory = path.join(vendorRoot, runtime.directory);
  const expected = await readChecksums(path.join(directory, "SHA256SUMS"));

  if ((await mismatches(directory, expected)).length === 0) {
    console.log(`ok       ${runtime.name}`);
    return;
  }

  console.log(`fetching ${runtime.name}`);
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-vendor-"));
  try {
    const download = path.join(scratch, path.basename(new URL(runtime.url).pathname));
    await downloadFile(runtime.url, download);

    if (runtime.archive) {
      const digest = await sha256(download);
      if (digest !== runtime.archive.sha256) {
        throw new Error(`archive checksum mismatch (expected ${runtime.archive.sha256}, got ${digest})`);
      }
      await run(systemTar(), ["-xf", download, "-C", scratch]);
      for (const file of expected.keys()) {
        await fs.copyFile(path.join(scratch, runtime.archive.prefix, file), path.join(directory, file));
      }
    } else {
      await fs.copyFile(download, path.join(directory, runtime.saveAs));
    }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }

  const wrong = await mismatches(directory, expected);
  if (wrong.length > 0) throw new Error(`checksum mismatch after download: ${wrong.join(", ")}`);
  console.log(`ready    ${runtime.name}`);
}

/**
 * bsdtar ships with Windows 10+ and reads zip archives. It is named by its full
 * path because a Git Bash shell puts GNU tar first on PATH, and GNU tar treats
 * "C:" in a file name as a remote host.
 */
function systemTar() {
  if (process.platform !== "win32") return "tar";
  return path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe");
}

/** Files that are missing or do not match SHA256SUMS. */
async function mismatches(directory, expected) {
  const wrong = [];
  for (const [file, digest] of expected) {
    const actual = await sha256(path.join(directory, file)).catch(() => undefined);
    if (actual !== digest) wrong.push(file);
  }
  return wrong;
}

async function readChecksums(filePath) {
  const checksums = new Map();
  for (const line of (await fs.readFile(filePath, "utf8")).split(/\r?\n/)) {
    const match = line.match(/^([A-Fa-f0-9]{64})\s+\*?(\S+)\s*$/);
    if (match) checksums.set(match[2], match[1].toLowerCase());
  }
  if (checksums.size === 0) throw new Error(`${filePath} lists no files`);
  return checksums;
}

async function downloadFile(url, destination) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`download failed with HTTP ${response.status}: ${url}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
}

async function sha256(filePath) {
  const hash = createHash("sha256");
  hash.update(await fs.readFile(filePath));
  return hash.digest("hex");
}
