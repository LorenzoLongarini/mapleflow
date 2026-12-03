import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runtimeCandidates, userDataPath } from "../core/paths.js";

const execFileAsync = promisify(execFile);

/**
 * MapleFlow ships the official DeepFilterNet Rust CLI for Windows x64. Its
 * default DeepFilterNet3 model is compiled into the upstream executable, so
 * cleanup works offline without Python, Torch, a download, or user setup.
 */
export interface DeepFilterNet3Options {
  /** Optional absolute replacement for the bundled deep-filter.exe runner. */
  runtimePath?: string;
  /** Optional absolute custom DeepFilterNet model archive passed with `-m`. */
  modelPath?: string;
  /** Enable the CLI post-filter. It may over-attenuate very noisy speech. */
  postFilter?: boolean;
  /** Explicitly start the runner with `--version` while checking its status. */
  verifyRuntime?: boolean;
}

export interface DeepFilterNet3Status {
  engine: "DeepFilterNet3";
  ready: boolean;
  /** The runner was successfully started with `--version` during this check. */
  verified: boolean;
  runtime: { path?: string; source?: string; exists: boolean };
  model: { path?: string; source?: string; exists: boolean; embedded: boolean };
  diagnostics: string[];
  requirements: {
    input: "48 kHz WAV";
    runner: "Bundled official DeepFilterNet Rust CLI for Windows x64";
    model: "Embedded DeepFilterNet3 model (custom archive optional)";
  };
}

export interface DeepFilterNet3RunResult {
  outputPath: string;
  runtimePath: string;
  modelPath?: string;
  modelSource: "embedded" | "custom";
  stdout: string;
  stderr: string;
}

/**
 * Inspect only known, explicit locations. We do not search PATH: a media
 * project must never start an unrelated executable named `deepFilter`.
 */
export async function getDeepFilterNet3Status(options: DeepFilterNet3Options = {}): Promise<DeepFilterNet3Status> {
  const runtime = await findRuntime(options.runtimePath);
  const model = await findModel(options.modelPath);
  const diagnostics: string[] = [];
  let verified = false;
  if (!runtime.path) {
    diagnostics.push("The bundled DeepFilterNet3 runtime is missing. Reinstall MapleFlow or choose an advanced replacement runner.");
  } else if (options.verifyRuntime) {
    try {
      const result = await execFileAsync(runtime.path, ["--version"], { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 });
      const versionText = `${result.stdout}\n${result.stderr}`.trim();
      if (!/deep[_-]?filter/i.test(versionText)) throw new Error(versionText || "The executable did not identify itself as DeepFilterNet.");
      verified = true;
      diagnostics.push(`Bundled DeepFilterNet3 engine verified (${versionText.split(/\r?\n/)[0]}).`);
    } catch (error) {
      diagnostics.push(`DeepFilterNet3 runner could not start: ${conciseProcessError(error)}`);
    }
  } else if (model.embedded) {
    diagnostics.push("Bundled DeepFilterNet3 engine is ready for local cleanup.");
  } else if (model.path) {
    diagnostics.push("DeepFilterNet3 runner and custom model are ready for local cleanup.");
  }

  return {
    engine: "DeepFilterNet3",
    ready: Boolean(runtime.path && (model.embedded || model.path) && (!options.verifyRuntime || verified)),
    verified,
    runtime: { path: runtime.path, source: runtime.source, exists: Boolean(runtime.path) },
    model: { path: model.path, source: model.source, exists: Boolean(model.path) || Boolean(model.embedded), embedded: Boolean(model.embedded) },
    diagnostics,
    requirements: {
      input: "48 kHz WAV",
      runner: "Bundled official DeepFilterNet Rust CLI for Windows x64",
      model: "Embedded DeepFilterNet3 model (custom archive optional)"
    }
  };
}

/** Arguments for the official upstream Rust CLI. `-m` is only for a custom model. */
export function deepFilterNet3CommandArgs(
  inputPath: string,
  outputDirectory: string,
  modelPath: string | undefined,
  options: Pick<DeepFilterNet3Options, "postFilter"> = {}
): string[] {
  return [
    ...(modelPath ? ["-m", modelPath] : []),
    "-o", outputDirectory,
    "-D",
    ...(options.postFilter ? ["--pf"] : []),
    inputPath
  ];
}

/**
 * Run the selected local DeepFilterNet3 CLI without a shell, then copy its
 * emitted WAV to the exact destination chosen by MapleFlow. The upstream CLI
 * chooses its output filename, so we use a fresh temporary output directory
 * and require exactly one WAV result.
 */
export async function runDeepFilterNet3(
  inputPath: string,
  outputPath: string,
  options: DeepFilterNet3Options = {}
): Promise<DeepFilterNet3RunResult> {
  const status = await getDeepFilterNet3Status(options);
  if (!status.ready || !status.runtime.path) {
    throw new Error(status.diagnostics.join(" "));
  }
  await requireWavFile(inputPath, "DeepFilterNet3 input");
  if (!path.isAbsolute(outputPath)) throw new Error("DeepFilterNet3 output path must be absolute.");
  if (path.extname(outputPath).toLowerCase() !== ".wav") throw new Error("DeepFilterNet3 output must be a .wav file.");

  const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-deepfilternet3-"));
  try {
    let stdout = "";
    let stderr = "";
    try {
      const output = await execFileAsync(
        status.runtime.path,
        deepFilterNet3CommandArgs(inputPath, outputDirectory, status.model.path, options),
        {
          windowsHide: true,
          timeout: 20 * 60_000,
          maxBuffer: 16 * 1024 * 1024
        }
      );
      stdout = output.stdout;
      stderr = output.stderr;
    } catch (error) {
      const detail = conciseProcessError(error);
      throw new Error(`DeepFilterNet3 failed. ${detail}`.trim(), { cause: error });
    }

    const generated = await findSingleGeneratedWav(outputDirectory);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.copyFile(generated, outputPath);
    return {
      outputPath,
      runtimePath: status.runtime.path,
      modelPath: status.model.path,
      modelSource: status.model.embedded ? "embedded" : "custom",
      stdout,
      stderr
    };
  } finally {
    await fs.rm(outputDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface LocatedPath {
  path?: string;
  source?: string;
  embedded?: boolean;
}

async function findRuntime(explicitPath?: string): Promise<LocatedPath> {
  const explicit = explicitPath ?? process.env.MAPLEFLOW_DEEPFILTERNET3_BIN;
  if (explicit) return locateFile(explicit, explicitPath ? "request" : "MAPLEFLOW_DEEPFILTERNET3_BIN");

  const candidates = [
    ...runtimeCandidates("deepfilternet", "deep-filter.exe").map((candidate) => ({ path: candidate, source: "bundled runtime" })),
    { path: userDataPath("deepfilternet", "deep-filter.exe"), source: "MapleFlow local runtime" }
  ];
  for (const candidate of candidates) {
    const located = await locateFile(candidate.path, candidate.source);
    if (located.path) return located;
  }
  return {};
}

async function findModel(explicitPath?: string): Promise<LocatedPath> {
  const explicit = explicitPath ?? process.env.MAPLEFLOW_DEEPFILTERNET3_MODEL;
  if (explicit) return locateModel(explicit, explicitPath ? "request" : "MAPLEFLOW_DEEPFILTERNET3_MODEL");
  return { source: "embedded in bundled DeepFilterNet3 runtime", embedded: true };
}

async function locateFile(candidate: string, source: string): Promise<LocatedPath> {
  if (!path.isAbsolute(candidate)) return {};
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile() && stat.size > 0 ? { path: path.resolve(candidate), source } : {};
  } catch {
    return {};
  }
}

async function locateModel(candidate: string, source: string): Promise<LocatedPath> {
  if (!path.isAbsolute(candidate)) return {};
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile() || stat.isDirectory() ? { path: path.resolve(candidate), source } : {};
  } catch {
    return {};
  }
}

async function requireWavFile(filePath: string, label: string): Promise<void> {
  if (!path.isAbsolute(filePath)) throw new Error(`${label} path must be absolute.`);
  if (path.extname(filePath).toLowerCase() !== ".wav") throw new Error(`${label} must be a .wav file.`);
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size === 0) throw new Error(`${label} is empty.`);
  } catch (error) {
    if (error instanceof Error && error.message.includes("empty")) throw error;
    throw new Error(`${label} does not exist: ${filePath}`);
  }
}

async function findSingleGeneratedWav(outputDirectory: string): Promise<string> {
  const files = (await fs.readdir(outputDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === ".wav")
    .map((entry) => path.join(outputDirectory, entry.name));
  if (files.length === 0) throw new Error("DeepFilterNet3 completed but did not create a WAV output.");
  if (files.length > 1) throw new Error("DeepFilterNet3 created multiple WAV outputs for one input; refusing to choose one silently.");
  return files[0];
}

function conciseProcessError(error: unknown): string {
  const result = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const output = [result.stderr, result.stdout, result.message]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join("\n")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-6)
    .join(" ");
  return output || "Check that the configured executable is a compatible DeepFilterNet CLI and that the model is DeepFilterNet3.";
}
