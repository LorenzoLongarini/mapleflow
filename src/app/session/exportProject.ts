import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectConstants } from "../../core/constants.js";
import { ToolError } from "../../core/errors.js";
import { pathExists } from "../../core/files.js";
import { writeProjectPackage } from "../../core/projectPackage.js";
import { exportFcpxml, exportXmeml } from "../../export/timelineXml.js";
import { renderCompositeTimelineVideo } from "../../media/ffmpeg/export.js";
import { optionalString } from "./args.js";
import type { SessionContext } from "./context.js";
import type { JobProgress } from "./progress.js";

export class ProjectExporter {
  private progress: JobProgress | null = null;
  private abortController: AbortController | null = null;
  /** Settles when the latest video export has fully stopped, whatever its outcome. */
  private running: Promise<void> = Promise.resolve();
  /** Folder exports go to when the caller names none; set by applying a preset. */
  private directory: string | undefined;

  constructor(private readonly ctx: SessionContext) {}

  setDirectory(directory: string | undefined): void {
    this.directory = directory;
  }

  getProgress(): JobProgress | { active: false } {
    return this.progress ?? { active: false };
  }

  /** Stop the active FFmpeg render. Safe to call repeatedly. */
  cancel(): { cancelled: boolean } {
    const controller = this.abortController;
    if (!controller || controller.signal.aborted) return { cancelled: false };
    controller.abort();
    if (this.progress) {
      this.progress = { ...this.progress, active: false, stage: "Cancelling" };
    }
    return { cancelled: true };
  }

  async run(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestedPath = optionalString(args.outputPath, "outputPath");
    // "export to clip.mp4" means a video, whatever the default mode is.
    const mode = optionalString(args.mode, "mode") ?? modeForExtension(requestedPath) ?? "mapleflow";
    const directory = this.directory ?? defaultExportDirectory();
    // A bare file name is a name for the export, not a place relative to
    // wherever the process was started.
    const outputPath = requestedPath
      ? path.resolve(directory, requestedPath)
      : path.join(directory, defaultExportName(this.ctx.projectPath, mode));
    const overwrite = args.overwrite === undefined ? true : Boolean(args.overwrite);
    if (!overwrite && await pathExists(outputPath)) throw new ToolError(`Output already exists: ${outputPath}`);
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    if (mode === "xml") {
      await fs.writeFile(outputPath, exportXmeml(this.ctx.timeline, this.ctx.manifest), "utf8");
      return { status: "finished", mode, outputPath };
    }
    if (mode === "fcpxml") {
      await fs.writeFile(outputPath, exportFcpxml(this.ctx.timeline, this.ctx.manifest), "utf8");
      return { status: "finished", mode, outputPath };
    }
    if (mode === "video") {
      if (this.abortController && !this.abortController.signal.aborted) {
        throw new ToolError("An export is already running. Cancel it before starting another one.");
      }
      // A cancelled export takes a moment to stop FFmpeg and clean up. The
      // next one waits for it instead of running alongside it.
      const controller = new AbortController();
      const previous = this.running;
      this.abortController = controller;
      this.progress = { active: true, percent: 0, stage: "Starting", startedAt: Date.now() };
      const run = (async () => {
        await previous;
        return this.renderVideo(outputPath, controller);
      })();
      this.running = run.then(() => undefined, () => undefined);
      try {
        return { status: "finished", mode, ...await run };
      } finally {
        if (this.abortController === controller) this.abortController = null;
      }
    }
    if (mode !== "mapleflow") {
      return {
        status: "notImplemented",
        mode,
        message: "Only MapleFlow project mode ('mapleflow') is implemented in the Windows port so far."
      };
    }
    await requireReplaceablePackagePath(outputPath);
    await writeProjectPackage(
      {
        timeline: this.ctx.timeline,
        manifest: this.ctx.manifest
      },
      outputPath,
      this.ctx.projectPath
    );
    return { status: "finished", mode, outputPath };
  }

  /**
   * Renders next to the destination and moves the file into place only when
   * it is complete, so a failed or cancelled export never leaves half a video
   * under the name the user asked for, nor destroys the one already there.
   */
  private async renderVideo(outputPath: string, controller: AbortController): Promise<Record<string, unknown>> {
    const startedAt = Date.now();
    const extension = path.extname(outputPath);
    const partialPath = path.join(
      path.dirname(outputPath),
      `${path.basename(outputPath, extension)}.${crypto.randomUUID().slice(0, 8)}.partial${extension}`
    );
    const owns = () => this.abortController === controller;
    try {
      const result = await renderCompositeTimelineVideo(
        this.ctx.timeline,
        this.ctx.manifest,
        (entry) => this.ctx.resolveRenderPath(entry),
        partialPath,
        (fraction, stage) => {
          if (!owns() || controller.signal.aborted) return;
          this.progress = { active: true, percent: Math.min(99, Math.round(fraction * 100)), stage, startedAt };
        },
        controller.signal
      );
      if (controller.signal.aborted) throw new ToolError("Export cancelled.");
      const savedPath = await saveRenderedVideo(partialPath, outputPath);
      if (owns()) this.progress = { active: false, percent: 100, stage: "Done", startedAt };
      if (savedPath === outputPath) return { ...result, outputPath };
      return {
        ...result,
        outputPath: savedPath,
        warning: `${outputPath} is open in another program, so the video was saved as ${savedPath}.`
      };
    } catch (error) {
      await fs.rm(partialPath, { force: true }).catch(() => undefined);
      if (controller.signal.aborted) {
        if (owns()) {
          this.progress = { active: false, percent: this.progress?.percent ?? 0, stage: "Cancelled", startedAt };
        }
        throw new ToolError("Export cancelled.");
      }
      if (owns()) this.progress = null;
      throw error;
    }
  }
}

/**
 * A package export swaps the whole destination for the new package and then
 * deletes what was there. That is right for an older copy of a project and
 * disastrous for anything else, such as a folder the caller meant as the
 * place to export into.
 */
async function requireReplaceablePackagePath(outputPath: string): Promise<void> {
  let stat;
  try {
    stat = await fs.stat(outputPath);
  } catch {
    return;
  }
  const entries = stat.isDirectory() ? await fs.readdir(outputPath) : undefined;
  if (entries && (entries.length === 0 || entries.includes(projectConstants.timelineFilename))) return;
  throw new ToolError(
    `${outputPath} already exists and is not a MapleFlow project, so it will not be replaced. ` +
    "Choose a new path for the package, for example one ending in .mapleflow."
  );
}

function defaultExportName(projectPath: string | undefined, mode: string): string {
  const base = projectPath ? path.basename(projectPath, path.extname(projectPath)) : projectConstants.defaultProjectName;
  const extension = mode === "xml" ? "xml" : mode === "fcpxml" ? "fcpxml" : mode === "video" ? "mp4" : projectConstants.fileExtension;
  return `${base}-export.${extension}`;
}

/**
 * The working directory is wherever the MCP client or a shortcut happened to
 * start the process, so an export without a folder goes to the user's Videos
 * folder instead, or to their home folder when there is none.
 */
function defaultExportDirectory(): string {
  const home = os.homedir();
  const videos = path.join(home, "Videos");
  return existsSync(videos) ? videos : home;
}

function modeForExtension(outputPath: string | undefined): string | undefined {
  switch (outputPath ? path.extname(outputPath).toLowerCase() : "") {
    case ".mp4":
    case ".mov":
    case ".webm":
      return "video";
    case ".xml":
      return "xml";
    case ".fcpxml":
      return "fcpxml";
    default:
      return undefined;
  }
}

/**
 * Move a finished render to the name the user asked for. A player that still
 * has the previous export open keeps Windows from replacing it; the render
 * may have taken a long time, so it is then kept under the next free name
 * beside the one asked for instead of being thrown away.
 */
export async function saveRenderedVideo(
  partialPath: string,
  outputPath: string,
  rename: (from: string, to: string) => Promise<void> = fs.rename
): Promise<string> {
  let failure: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await rename(partialPath, outputPath);
      return outputPath;
    } catch (error) {
      failure = error;
      if (!isLockedFileError(error)) break;
      // A scanner lets go within moments; a player does not.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  if (isLockedFileError(failure)) {
    const extension = path.extname(outputPath);
    const stem = outputPath.slice(0, outputPath.length - extension.length);
    for (let copy = 2; copy <= 20; copy++) {
      const candidate = `${stem} (${copy})${extension}`;
      if (await pathExists(candidate)) continue;
      try {
        await rename(partialPath, candidate);
        return candidate;
      } catch {
        break;
      }
    }
  }
  throw new ToolError(
    `The video was rendered but could not be saved as ${outputPath}: `
    + `${failure instanceof Error ? failure.message : String(failure)}. Close it if it is open in a player and export again.`
  );
}

function isLockedFileError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES";
}
