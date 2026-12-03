import { spawn } from "node:child_process";
import { ffmpegBinary } from "../binaries.js";

/** Enough of the log to explain a failure; FFmpeg reports the cause last. */
const keptLogBytes = 256 * 1024;

/**
 * Runs FFmpeg to completion. Only the tail of its log is kept: a long render
 * that warns on every frame would otherwise fill a fixed buffer and be killed
 * for it, minutes into an export.
 */
export async function runFfmpeg(args: string[], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  if (process.env.MAPLEFLOW_FFMPEG_LOG_ARGS) {
    console.error(["ffmpeg", ...args].join(" "));
  }
  throwIfAborted(options.signal);
  const timeoutMs = options.timeoutMs ?? 60_000;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegBinary(), args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let log = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    const onAbort = () => child.kill();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      log = (log + chunk).slice(-keptLogBytes);
    });
    child.on("error", (error) => settle(new Error(`FFmpeg could not be started: ${error.message}`, { cause: error })));
    child.on("close", (code) => {
      if (options.signal?.aborted) {
        settle(abortError());
      } else if (timedOut) {
        settle(new Error(
          `FFmpeg timed out after ${Math.round(timeoutMs / 1000)} s and was stopped. `
          + "The source may be very long or heavy for this machine."
        ));
      } else if (code === 0) {
        settle();
      } else {
        settle(new Error(`FFmpeg failed:\n${conciseFfmpegError(log) || `exit code ${String(code)}`}`));
      }
    });
  });
}

function conciseFfmpegError(log: string): string {
  const lines = log
    // Progress lines end in a carriage return and overwrite each other.
    .split(/[\r\n]+/)
    .map((line) => line.trim().replace(/^\[[^\]]+\]\s*/, ""))
    .filter(Boolean);
  const actionable = [...new Set(lines.filter((line) =>
    /cannot|could not|failed|error|invalid|unknown|not found|no such file|nothing was written|unsupported/i.test(line)
  ))];
  if (actionable.length > 0) return actionable.slice(0, 4).join("\n");
  return lines.filter((line) => !/^frame=\s*/.test(line)).slice(-4).join("\n");
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function abortError(): Error {
  const error = new Error("Export cancelled.");
  error.name = "AbortError";
  return error;
}

/** Four decimals is finer than one frame at any project rate and keeps filter expressions short. */
export function round(value: number): number {
  return Number(value.toFixed(4));
}
