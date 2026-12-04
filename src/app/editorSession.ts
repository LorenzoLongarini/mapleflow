import { existsSync } from "node:fs";
import path from "node:path";
import { ProjectStore, type TimelineQuery } from "./projectStore.js";
import { ToolError } from "../core/errors.js";
import { timelineTotalFrames } from "../core/timeline.js";
import { AudioCleaner } from "./session/audioCleanup.js";
import * as clips from "./session/clips.js";
import { SessionContext } from "./session/context.js";
import * as effects from "./session/effects.js";
import { ProjectExporter } from "./session/exportProject.js";
import * as groups from "./session/groups.js";
import * as inspect from "./session/inspect.js";
import * as loudness from "./session/loudness.js";
import * as mediaLibrary from "./session/mediaLibrary.js";
import type { JobProgress } from "./session/progress.js";
import * as proxies from "./session/proxies.js";
import * as text from "./session/text.js";
import * as tracks from "./session/tracks.js";
import { Transcriber } from "./session/transcription.js";

export { ToolError };

type Args = Record<string, unknown>;
type Result = Record<string, unknown>;

/**
 * The editing API shared by the MCP server and the UI server. Every tool maps
 * to one method here; the work itself lives in the modules under `session/`.
 */
export class EditorSession {
  private readonly context: SessionContext;
  private readonly exporter: ProjectExporter;
  private readonly transcriber: Transcriber;
  private readonly audioCleaner: AudioCleaner;
  private autosaveTimer: ReturnType<typeof setInterval> | null = null;

  constructor(store: ProjectStore) {
    this.context = new SessionContext(store);
    this.exporter = new ProjectExporter(this.context);
    this.transcriber = new Transcriber(this.context);
    this.audioCleaner = new AudioCleaner(this.context);
  }

  getExportProgress(): JobProgress | { active: false } {
    return this.exporter.getProgress();
  }

  getAudioCleanupProgress(): JobProgress | { active: false } {
    return this.audioCleaner.getProgress();
  }

  getTranscriptionProgress(): JobProgress | { active: false; percent?: number; stage?: string } {
    return this.transcriber.getProgress();
  }

  /** Stop the active FFmpeg render. Safe to call repeatedly. */
  cancelExport(): { cancelled: boolean } {
    return this.exporter.cancel();
  }

  startAutosave(intervalMs = 60_000): void {
    this.stopAutosave();
    if (!this.context.projectPath) return;
    this.autosaveTimer = setInterval(() => {
      this.context.save().catch(() => {});
    }, intervalMs);
  }

  stopAutosave(): void {
    if (this.autosaveTimer !== null) {
      clearInterval(this.autosaveTimer);
      this.autosaveTimer = null;
    }
  }

  resolveMediaByRef(mediaRef: string): string | undefined {
    const asset = this.context.manifest.entries.find((entry) => entry.id === mediaRef);
    return asset ? this.context.resolveMediaPath(asset.source) : undefined;
  }

  resolvePreviewMediaByRef(mediaRef: string): string | undefined {
    const asset = this.context.manifest.entries.find((entry) => entry.id === mediaRef);
    if (!asset) return undefined;
    if (asset.type === "video" && asset.proxyRelativePath && this.context.projectPath) {
      const proxyPath = path.join(this.context.projectPath, asset.proxyRelativePath);
      if (existsSync(proxyPath)) return proxyPath;
    }
    return this.context.resolveMediaPath(asset.source);
  }

  getProjectInfo(): Result {
    return {
      projectPath: this.context.projectPath ?? null,
      canSave: Boolean(this.context.projectPath),
      revision: this.context.revision
    };
  }

  /** Every ID a client may refer to: tracks, clips, their groups, media and folders. */
  projectIds(): string[] {
    const ids: string[] = [];
    for (const track of this.context.timeline.tracks) {
      ids.push(track.id);
      for (const clip of track.clips) {
        ids.push(clip.id, clip.mediaRef);
        if (clip.linkGroupId) ids.push(clip.linkGroupId);
        if (clip.editGroupId) ids.push(clip.editGroupId);
        if (clip.captionGroupId) ids.push(clip.captionGroupId);
      }
    }
    for (const entry of this.context.manifest.entries) ids.push(entry.id);
    for (const folder of this.context.manifest.folders) ids.push(folder.id);
    return ids;
  }

  async getProjectRecovery(): Promise<Result> {
    const recovery = await this.context.store.getRecoveryInfo();
    return {
      available: recovery.available,
      files: recovery.files,
      updatedAt: recovery.updatedAt
    };
  }

  async restoreProjectRecovery(): Promise<Result> {
    return { status: "restored", recovery: await this.context.restoreRecovery() };
  }

  async saveProject(): Promise<Result> {
    if (!this.context.projectPath) throw new ToolError("save requires an opened project path.");
    await this.context.save();
    return { status: "saved", projectPath: this.context.projectPath };
  }

  async undo(): Promise<Result> {
    await this.context.undo();
    return { status: "undone", totalFrames: timelineTotalFrames(this.context.timeline) };
  }

  listModels(type?: string): Result {
    return {
      type: type ?? "all",
      models: [],
      canGenerate: false,
      note: "Generation is not implemented in the Windows port yet."
    };
  }

  getTimeline(args: TimelineQuery = {}): Result {
    return this.context.store.getTimelinePayload(args);
  }

  inspectTimeline(args: Args): Result {
    return inspect.inspectTimeline(this.context, args);
  }

  renderPreviewFrame(args: Args): Promise<Result> {
    return inspect.renderPreviewFrame(this.context, args);
  }

  setProjectSettings(args: Args): Promise<Result> {
    return tracks.setProjectSettings(this.context, args);
  }

  changeSpeed(args: Args): Promise<Result> {
    return tracks.changeSpeed(this.context, args);
  }

  addTracks(args: Args): Promise<Result> {
    return tracks.addTracks(this.context, args);
  }

  removeTracks(args: Args): Promise<Result> {
    return tracks.removeTracks(this.context, args);
  }

  moveTracks(args: Args): Promise<Result> {
    return tracks.moveTracks(this.context, args);
  }

  setTrackProperties(args: Args): Promise<Result> {
    return tracks.setTrackProperties(this.context, args);
  }

  addClips(args: Args): Promise<Result> {
    return clips.addClips(this.context, args);
  }

  insertClips(args: Args): Promise<Result> {
    return clips.insertClips(this.context, args);
  }

  removeClips(args: Args): Promise<Result> {
    return clips.removeClips(this.context, args);
  }

  moveClips(args: Args): Promise<Result> {
    return clips.moveClips(this.context, args);
  }

  splitClips(args: Args): Promise<Result> {
    return clips.splitClips(this.context, args);
  }

  rippleDeleteRanges(args: Args): Promise<Result> {
    return clips.rippleDeleteRanges(this.context, args);
  }

  setClipProperties(args: Args): Promise<Result> {
    return clips.setClipProperties(this.context, args);
  }

  setKeyframes(args: Args): Promise<Result> {
    return clips.setKeyframes(this.context, args);
  }

  groupClips(args: Args): Promise<Result> {
    return groups.groupClips(this.context, args);
  }

  ungroupClips(args: Args): Promise<Result> {
    return groups.ungroupClips(this.context, args);
  }

  applyEffect(args: Args): Promise<Result> {
    return effects.applyEffect(this.context, args);
  }

  removeEffect(args: Args): Promise<Result> {
    return effects.removeEffect(this.context, args);
  }

  applyColor(args: Args): Promise<Result> {
    return effects.applyColor(this.context, args);
  }

  inspectColor(args: Args): Result {
    return effects.inspectColor(this.context, args);
  }

  addTexts(args: Args): Promise<Result> {
    return text.addTexts(this.context, args);
  }

  addCaptions(args: Args): Promise<Result> {
    return text.addCaptions(this.context, args);
  }

  getMedia(): Result {
    return mediaLibrary.getMedia(this.context);
  }

  searchMedia(args: Args): Result {
    return mediaLibrary.searchMedia(this.context, args);
  }

  inspectMedia(args: Args): Promise<Result> {
    return inspect.inspectMedia(this.context, args);
  }

  importMedia(args: Args): Promise<Result> {
    return mediaLibrary.importMedia(this.context, args);
  }

  relinkMedia(args: Args): Promise<Result> {
    return mediaLibrary.relinkMedia(this.context, args);
  }

  renameMedia(args: Args): Promise<Result> {
    return mediaLibrary.renameMedia(this.context, args);
  }

  deleteMedia(args: Args): Promise<Result> {
    return mediaLibrary.deleteMedia(this.context, args);
  }

  generateImage(args: Args): Promise<Result> {
    return mediaLibrary.generateImage(this.context, args);
  }

  listFolders(): Result {
    return mediaLibrary.listFolders(this.context);
  }

  createFolder(args: Args): Promise<Result> {
    return mediaLibrary.createFolder(this.context, args);
  }

  renameFolder(args: Args): Promise<Result> {
    return mediaLibrary.renameFolder(this.context, args);
  }

  moveToFolder(args: Args): Promise<Result> {
    return mediaLibrary.moveToFolder(this.context, args);
  }

  deleteFolder(args: Args): Promise<Result> {
    return mediaLibrary.deleteFolder(this.context, args);
  }

  attachLottieProxy(args: Args): Promise<Result> {
    return proxies.attachLottieProxy(this.context, args);
  }

  attachVideoPreviewProxy(args: Args): Promise<Result> {
    return proxies.attachVideoPreviewProxy(this.context, args);
  }

  exportProject(args: Args): Promise<Result> {
    return this.exporter.run(args);
  }

  /** Where exports go from now on when no folder is named; undefined restores the Videos folder. */
  setExportDirectory(directory: string | undefined): void {
    this.exporter.setDirectory(directory);
  }

  measureLoudness(args: Args): Promise<Result> {
    return loudness.measureClipLoudness(this.context, args);
  }

  getTranscript(args: Args): Promise<Result> {
    return this.transcriber.run(args);
  }

  cleanAudio(args: Args): Promise<Result> {
    return this.audioCleaner.run(args);
  }

  getAudioCleanupStatus(args: Args = {}): Promise<Result> {
    return this.audioCleaner.getStatus(args);
  }
}
