import path from "node:path";
import { ToolError } from "../../core/errors.js";
import type { MediaManifest, MediaManifestEntry, MediaSource, ProjectPackageContents, Timeline } from "../../core/types.js";
import type { ProjectStore } from "../projectStore.js";

/**
 * What every session operation works against: the open project, its undo
 * history and the derived state that has to be dropped when the project
 * changes.
 */
export class SessionContext {
  readonly previewFrameCache = new Map<number, Record<string, unknown>>();
  /** Bumped on every mutation: the UI polls it to auto-refresh after external (MCP/agent) edits. */
  revision = 0;
  private readonly undoStack: ProjectPackageContents[] = [];
  private pending: Promise<unknown> = Promise.resolve();

  constructor(readonly store: ProjectStore) {}

  get projectPath(): string | undefined {
    return this.store.projectPath;
  }

  get timeline(): Timeline {
    return this.store.timeline;
  }

  get manifest(): MediaManifest {
    return this.store.manifest;
  }

  asset(id: string): MediaManifestEntry {
    const asset = this.manifest.entries.find((entry) => entry.id === id);
    if (!asset) throw new ToolError(`Media asset not found: ${id}`);
    return asset;
  }

  resolveMediaPath(source: MediaSource): string | undefined {
    if ("external" in source) return source.external.absolutePath;
    if (!this.projectPath) return source.project.relativePath;
    return path.join(this.projectPath, source.project.relativePath);
  }

  /** Rendering path: browser-native animations use a pre-rendered video proxy when available. */
  resolveRenderPath(entry: MediaManifestEntry): string | undefined {
    if ((entry.type === "lottie" || entry.animated) && entry.proxyRelativePath && this.projectPath) {
      return path.join(this.projectPath, entry.proxyRelativePath);
    }
    return this.resolveMediaPath(entry.source);
  }

  replaceTimeline(timeline: Timeline): void {
    this.store.replaceTimeline(timeline);
    this.previewFrameCache.clear();
    this.revision += 1;
  }

  replaceManifest(manifest: MediaManifest): void {
    this.store.replaceManifest(manifest);
    this.previewFrameCache.clear();
    this.revision += 1;
  }

  /**
   * Runs one undoable edit: the project is saved when `work` succeeds and
   * rolled back to its previous state when it throws.
   */
  edit<T>(_label: string, work: () => T | Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      const snapshot = this.store.snapshot();
      this.undoStack.push(snapshot);
      try {
        const result = await work();
        await this.store.save();
        return result;
      } catch (error) {
        this.undoStack.pop();
        this.store.restore(snapshot);
        this.previewFrameCache.clear();
        throw error;
      }
    });
  }

  undo(): Promise<void> {
    return this.exclusive(async () => {
      const previous = this.undoStack.pop();
      if (!previous) throw new ToolError("No assistant edit to undo this session.");
      this.store.restore(previous);
      this.previewFrameCache.clear();
      await this.store.save();
      this.revision += 1;
    });
  }

  save(): Promise<void> {
    return this.exclusive(() => this.store.save());
  }

  /** Replaces the project with its recovery copy, in turn with every other change. */
  restoreRecovery(): ReturnType<ProjectStore["restoreRecovery"]> {
    return this.exclusive(async () => {
      const recovery = await this.store.restoreRecovery();
      this.previewFrameCache.clear();
      this.revision += 1;
      return recovery;
    });
  }

  /**
   * The UI, MCP clients and the autosave timer all reach one session, and an
   * edit spans awaits (its own work, then the save). Without a queue two of
   * them interleave: the later one starts from a stale copy and overwrites
   * the earlier one's change, a failing edit rolls back and pops the undo
   * entry of a neighbour that succeeded, and two saves write the same files
   * at once. Everything that changes or saves the project waits its turn.
   */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.pending.then(work, work);
    this.pending = result.catch(() => undefined);
    return result;
  }
}
