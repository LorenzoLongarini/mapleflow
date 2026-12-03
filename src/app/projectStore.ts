import type { MediaManifest, ProjectPackageContents, Timeline } from "../core/types.js";
import { createMediaManifest, createTimeline } from "../core/types.js";
import {
  getProjectPackageRecoveryInfo,
  readProjectPackage,
  restoreProjectPackageRecovery,
  writeProjectPackage,
  type ProjectPackageRecoveryInfo
} from "../core/projectPackage.js";
import { pathExists } from "../core/files.js";
import { timelineTotalFrames } from "../core/timeline.js";
import { compactTimelinePayload, type TimelineWindow } from "../core/compact.js";

export interface TimelineQuery {
  startFrame?: number;
  endFrame?: number;
  expandCaptions?: boolean;
}

export class ProjectStore {
  private constructor(
    readonly projectPath: string | undefined,
    private contents: ProjectPackageContents
  ) {}

  static async open(projectPath?: string, options: { createIfMissing?: boolean } = {}): Promise<ProjectStore> {
    if (!projectPath) {
      return new ProjectStore(undefined, {
        timeline: createTimeline(),
        manifest: createMediaManifest()
      });
    }
    if (options.createIfMissing && !(await pathExists(projectPath))) {
      const contents = {
        timeline: createTimeline(),
        manifest: createMediaManifest()
      };
      await writeProjectPackage(contents, projectPath);
      return new ProjectStore(projectPath, contents);
    }
    return new ProjectStore(projectPath, await readProjectPackage(projectPath));
  }

  async reload(): Promise<void> {
    if (!this.projectPath) return;
    this.contents = await readProjectPackage(this.projectPath);
  }

  get timeline(): Timeline {
    return this.contents.timeline;
  }

  get manifest(): MediaManifest {
    return this.contents.manifest ?? createMediaManifest();
  }

  getTimelinePayload(query: TimelineQuery = {}): Record<string, unknown> {
    const totalFrames = timelineTotalFrames(this.timeline);
    const window = normalizeWindow(query, totalFrames);
    const compact = compactTimelinePayload(this.timeline, window, query.expandCaptions === true);
    return {
      ...compact,
      totalFrames,
      ...(window ? { window: [window.startFrame, window.endFrame] } : {}),
      currentFrame: 0,
      canGenerate: false
    };
  }

  getMediaPayload(): MediaManifest {
    return this.manifest;
  }

  snapshot(): ProjectPackageContents {
    return structuredClone({
      timeline: this.timeline,
      manifest: this.manifest,
      generationLog: this.contents.generationLog
    });
  }

  restore(snapshot: ProjectPackageContents): void {
    this.contents = structuredClone(snapshot);
  }

  replaceTimeline(timeline: Timeline): void {
    this.contents.timeline = timeline;
  }

  replaceManifest(manifest: MediaManifest): void {
    this.contents.manifest = manifest;
  }

  async save(): Promise<void> {
    if (!this.projectPath) return;
    await writeProjectPackage(
      {
        timeline: this.timeline,
        manifest: this.manifest,
        generationLog: this.contents.generationLog
      },
      this.projectPath,
      this.projectPath
    );
  }

  async getRecoveryInfo(): Promise<ProjectPackageRecoveryInfo> {
    return getProjectPackageRecoveryInfo(this.projectPath);
  }

  async restoreRecovery(): Promise<ProjectPackageRecoveryInfo> {
    if (!this.projectPath) throw new Error("restore recovery requires an opened project path.");
    const info = await restoreProjectPackageRecovery(this.projectPath);
    await this.reload();
    return info;
  }
}

function normalizeWindow(query: TimelineQuery, totalFrames: number): TimelineWindow | undefined {
  if (query.startFrame === undefined && query.endFrame === undefined) return undefined;
  const startFrame = query.startFrame ?? 0;
  const endFrame = query.endFrame ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || startFrame < 0 || startFrame >= endFrame) {
    throw new Error(`Invalid window [${startFrame}, ${endFrame}): startFrame must be a non-negative integer less than endFrame`);
  }
  return { startFrame, endFrame: Math.min(endFrame, totalFrames) };
}
