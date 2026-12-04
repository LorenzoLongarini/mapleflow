import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { createReadStream, createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { runtimeCandidates, userDataPath } from "../core/paths.js";

export interface WhisperModelDefinition {
  id: string;
  name: string;
  sizeBytes: number;
  sha1: string;
  /** What the user trades off by picking this model. */
  note: string;
  recommended?: boolean;
}

export interface WhisperModelStatus extends WhisperModelDefinition {
  installed: boolean;
  active: boolean;
  path?: string;
}

export interface WhisperDownloadProgress {
  modelId?: string;
  state: "idle" | "downloading" | "verifying" | "complete" | "error";
  receivedBytes: number;
  totalBytes: number;
  percent: number;
  message?: string;
}

const defaultModelId = "large-v3-turbo-q5_0";

// No model ships with the app: the installer would be over 500 MB heavier and
// the right trade-off between speed, accuracy and disk space is the user's call.
const modelCatalog: WhisperModelDefinition[] = [
  { id: "tiny", name: "Tiny", sizeBytes: 75 * 1024 ** 2, sha1: "bd577a113a864445d4c299885e0cb97d4ba92b5f", note: "Fastest; rough accuracy, weakest outside English." },
  { id: "base", name: "Base", sizeBytes: 142 * 1024 ** 2, sha1: "465707469ff3a37a2b9b8d8f89f2f99de7299dac", note: "Fast; basic accuracy." },
  { id: "small", name: "Small", sizeBytes: 466 * 1024 ** 2, sha1: "55356645c2b361a969dfd0ef2c5a50d530afd8d5", note: "Balanced choice for older machines." },
  { id: "medium", name: "Medium", sizeBytes: Math.round(1.5 * 1024 ** 3), sha1: "fd9727b6e1217c2f614f9b698455c4ffd82463b4", note: "Accurate; slow without a fast CPU." },
  { id: "large-v3-turbo-q5_0", name: "Large v3 Turbo · Q5", sizeBytes: 547 * 1024 ** 2, sha1: "e050f7970618a659205450ad97eb95a18d69c9ee", note: "Close to the best accuracy at a fraction of the time and size.", recommended: true },
  { id: "large-v3-turbo", name: "Large v3 Turbo", sizeBytes: Math.round(1.5 * 1024 ** 3), sha1: "4af2b29d7ec73d781377bfd1758ca957a807e941", note: "Turbo without quantisation: marginally more accurate, three times the size." },
  { id: "large-v3-q5_0", name: "Large v3 · Q5", sizeBytes: Math.round(1.1 * 1024 ** 3), sha1: "e6e2ed78495d403bef4b7cff42ef4aaadcfea8de", note: "Top accuracy, quantised; slow on CPU." },
  { id: "large-v3", name: "Large v3", sizeBytes: Math.round(2.9 * 1024 ** 3), sha1: "ad82bf6a9043ceed055076d0fd39f5f186ff8062", note: "Top accuracy; slowest and needs about 4 GB of memory." }
];

/** Raised when transcription is requested before the selected model was downloaded. */
export class SpeechModelMissingError extends Error {
  constructor(readonly model: WhisperModelDefinition) {
    super(`The speech model "${model.name}" is not installed. Download it from the speech model manager first.`);
  }
}

let running: { process: ChildProcess; endpoint: string; modelId: string; modelPath: string } | undefined;
let starting: Promise<string> | undefined;
let downloadProgress: WhisperDownloadProgress = idleDownloadProgress();
let downloadTask: Promise<void> | undefined;

export async function listWhisperModels(activeModelId?: string): Promise<WhisperModelStatus[]> {
  return Promise.all(modelCatalog.map(async (model) => {
    const modelPath = await installedModelPath(model.id);
    return {
      ...model,
      installed: Boolean(modelPath),
      active: model.id === (activeModelId ?? running?.modelId),
      path: modelPath
    };
  }));
}

export function getWhisperDownloadProgress(): WhisperDownloadProgress {
  return { ...downloadProgress };
}

export function startWhisperModelDownload(modelId: string): WhisperDownloadProgress {
  const model = requireModel(modelId);
  if (downloadTask) throw new Error(`A Whisper model download is already running (${downloadProgress.modelId}).`);
  downloadProgress = {
    modelId,
    state: "downloading",
    receivedBytes: 0,
    totalBytes: model.sizeBytes,
    percent: 0,
    message: `Downloading ${model.name}…`
  };
  downloadTask = downloadModel(model)
    .catch((error: unknown) => {
      downloadProgress = {
        ...downloadProgress,
        state: "error",
        message: error instanceof Error ? error.message : String(error)
      };
    })
    .finally(() => { downloadTask = undefined; });
  return getWhisperDownloadProgress();
}

export async function ensureWhisperServer(modelId = defaultModelId): Promise<string> {
  const model = requireModel(modelId);
  const modelPath = await installedModelPath(model.id);
  if (!modelPath) throw new SpeechModelMissingError(model);
  if (running && running.modelId === model.id && running.process.exitCode === null) return running.endpoint;
  if (starting) return starting;
  starting = startServer(model.id, modelPath).finally(() => { starting = undefined; });
  return starting;
}

export async function stopWhisperServer(): Promise<void> {
  const current = running;
  running = undefined;
  if (!current || current.process.exitCode !== null) return;
  current.process.kill();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (current.process.exitCode === null) current.process.kill("SIGKILL");
      resolve();
    }, 2_000);
    current.process.once("exit", () => { clearTimeout(timer); resolve(); });
  });
}

/**
 * whisper.cpp uses four threads unless told otherwise, which leaves most of a
 * modern processor idle: on a 16-core machine sixteen threads transcribe almost
 * three times faster. One thread per physical core is where it stops paying,
 * and Node counts logical cores, hence the half.
 */
export function whisperThreads(logicalCores = os.availableParallelism()): number {
  return Math.max(4, Math.min(16, Math.floor(logicalCores / 2)));
}

async function startServer(modelId: string, modelPath: string): Promise<string> {
  await stopWhisperServer();
  const executable = await whisperServerExecutable();
  const port = await freeLoopbackPort();
  const endpoint = `http://127.0.0.1:${port}`;
  const child = spawn(executable, [
    "--model", modelPath,
    "--host", "127.0.0.1",
    "--port", String(port),
    "--language", "auto",
    "--threads", String(whisperThreads())
  ], {
    cwd: path.dirname(executable),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let diagnostics = "";
  child.stdout?.on("data", (chunk) => { diagnostics = `${diagnostics}${chunk}`.slice(-4_000); });
  child.stderr?.on("data", (chunk) => { diagnostics = `${diagnostics}${chunk}`.slice(-4_000); });
  running = { process: child, endpoint, modelId, modelPath };
  child.once("exit", () => {
    if (running?.process === child) running = undefined;
  });
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) {
      running = undefined;
      throw new Error(`whisper-server stopped while loading ${modelId}. ${diagnostics.trim()}`.trim());
    }
    try {
      const response = await fetch(`${endpoint}/`, { signal: AbortSignal.timeout(800) });
      if (response.status < 500) return endpoint;
    } catch { /* The model is still loading. */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  await stopWhisperServer();
  throw new Error(`whisper-server did not become ready for ${modelId}. ${diagnostics.trim()}`.trim());
}

async function downloadModel(model: WhisperModelDefinition): Promise<void> {
  const destinationDirectory = userModelsDirectory();
  await fsp.mkdir(destinationDirectory, { recursive: true });
  const destination = path.join(destinationDirectory, modelFilename(model.id));
  const partial = `${destination}.partial`;
  await fsp.rm(partial, { force: true });
  const response = await fetch(modelUrl(model.id), { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`Model download failed with HTTP ${response.status}.`);
  const headerSize = Number(response.headers.get("content-length") ?? 0);
  if (headerSize > 0) downloadProgress.totalBytes = headerSize;
  const source = Readable.fromWeb(response.body as never);
  source.on("data", (chunk: Buffer) => {
    downloadProgress.receivedBytes += chunk.length;
    const total = Math.max(1, downloadProgress.totalBytes);
    downloadProgress.percent = Math.min(99, Math.round(downloadProgress.receivedBytes / total * 1000) / 10);
  });
  try {
    await pipeline(source, createWriteStream(partial, { flags: "wx" }));
    downloadProgress = { ...downloadProgress, state: "verifying", percent: 99, message: `Verifying ${model.name}…` };
    const digest = await sha1File(partial);
    if (digest !== model.sha1) throw new Error(`Model verification failed (expected ${model.sha1}, got ${digest}).`);
    await fsp.rename(partial, destination);
    downloadProgress = {
      ...downloadProgress,
      state: "complete",
      receivedBytes: downloadProgress.totalBytes,
      percent: 100,
      message: `${model.name} is ready.`
    };
  } catch (error) {
    await fsp.rm(partial, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function installedModelPath(modelId: string): Promise<string | undefined> {
  const candidate = path.join(userModelsDirectory(), modelFilename(modelId));
  try {
    const stat = await fsp.stat(candidate);
    return stat.isFile() && stat.size > 1024 ? candidate : undefined;
  } catch {
    return undefined;
  }
}

async function whisperServerExecutable(): Promise<string> {
  for (const candidate of runtimeCandidates("whisper", "whisper-server.exe")) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "The whisper-server.exe runtime is missing. Reinstall MapleFlow, or run \"npm run vendor\" in a source checkout."
  );
}

function userModelsDirectory(): string {
  return userDataPath("models");
}

function modelFilename(modelId: string): string {
  return `ggml-${modelId}.bin`;
}

function modelUrl(modelId: string): string {
  return `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${modelFilename(modelId)}?download=true`;
}

function requireModel(modelId: string): WhisperModelDefinition {
  const model = modelCatalog.find((candidate) => candidate.id === modelId);
  if (!model) throw new Error(`Unsupported Whisper model: ${modelId}`);
  return model;
}

async function sha1File(filePath: string): Promise<string> {
  const hash = createHash("sha1");
  await pipeline(createReadStream(filePath), hash);
  return hash.digest("hex");
}

async function freeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function idleDownloadProgress(): WhisperDownloadProgress {
  return { state: "idle", receivedBytes: 0, totalBytes: 0, percent: 0 };
}
