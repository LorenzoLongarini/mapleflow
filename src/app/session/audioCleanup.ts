import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { projectConstants } from "../../core/constants.js";
import { ToolError } from "../../core/errors.js";
import { removeTempDirectory } from "../../core/files.js";
import { allClips, resolveSelectedAudioClipIds } from "../../core/tracks.js";
import { createClip, createTrack, type MediaManifestEntry } from "../../core/types.js";
import { getDeepFilterNet3Status, runDeepFilterNet3 } from "../../media/deepFilterNet.js";
import { alignAudioWavDuration, extractAudioWav, renderAudioSelectionWav } from "../../media/ffmpeg/audio.js";
import { optionalString, stringArray, stringValue } from "./args.js";
import type { SessionContext } from "./context.js";
import type { JobProgress } from "./progress.js";

export class AudioCleaner {
  /**
   * The cleanup runner is deliberately local and can take a while on long
   * selections.  Keep a small polling-friendly state just like export and
   * transcription so the UI can describe what is happening instead of only
   * showing an indeterminate loader.
   */
  private progress: JobProgress | null = null;

  constructor(private readonly ctx: SessionContext) {}

  getProgress(): JobProgress | { active: false } {
    return this.progress ?? { active: false };
  }

  /**
   * Render the selected audio/edit/link group, clean it with a locally
   * configured DeepFilterNet3 runner and put the resulting mix on a fresh
   * timeline lane.  The original clips are retained for undo and can be
   * muted as one operation so they never double with the cleaned mix.
   */
  async run(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.ctx.projectPath) throw new ToolError("clean_audio requires a saved project path.");
    if (this.progress?.active) throw new ToolError("Audio cleanup is already in progress.");
    const requestedClipIds = args.clipIds === undefined ? [] : stringArray(args.clipIds, "clipIds");
    const mediaRef = args.mediaRef === undefined ? undefined : stringValue(args.mediaRef, "mediaRef");
    if (!requestedClipIds.length && !mediaRef) throw new ToolError("Select timeline clips or pass mediaRef for audio cleanup.");

    const runtimePath = optionalString(args.runtimePath, "runtimePath");
    const modelPath = optionalString(args.modelPath, "modelPath");
    const postFilter = args.postFilter === true;
    const replaceOriginal = args.replaceOriginal !== false;
    const startedAt = Date.now();
    const cleanedId = crypto.randomUUID();
    const destination = path.join(this.ctx.projectPath, projectConstants.mediaDirectoryName, `deepfilternet3-${cleanedId.slice(0, 8)}.wav`);
    let tempDirectory: string | undefined;
    let inputPath = "";
    let processedPath = "";
    let alignedPath = "";
    let sourceClipIds: string[] = [];
    let startFrame = 0;
    let durationSeconds = 0;
    let sourceName = "selected audio";
    let completed = false;

    this.progress = { active: true, percent: 2, stage: "Checking DeepFilterNet3", startedAt };

    try {
      const status = await getDeepFilterNet3Status({ runtimePath, modelPath });
      if (!status.ready) throw new ToolError(status.diagnostics.join(" ") || "DeepFilterNet3 is not ready.");

      this.progress = { active: true, percent: 8, stage: "Preparing selected audio", startedAt };
      tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-deepfilternet3-"));
      inputPath = path.join(tempDirectory, "input-48k.wav");
      processedPath = path.join(tempDirectory, "cleaned.wav");
      alignedPath = path.join(tempDirectory, "cleaned-aligned.wav");
      if (requestedClipIds.length > 0) {
        const requested = allClips(this.ctx.timeline)
          .filter(({ clip }) => requestedClipIds.includes(clip.id));
        if (!requested.length) throw new ToolError("None of the selected timeline clips exists.");
        sourceClipIds = resolveSelectedAudioClipIds(this.ctx.timeline, requestedClipIds);
        if (sourceClipIds.length === 0 && mediaRef) {
          const asset = this.ctx.asset(mediaRef);
          const sourcePath = this.ctx.resolveMediaPath(asset.source);
          if (!sourcePath || !existsSync(sourcePath)) throw new ToolError(`Audio source is unavailable: ${asset.name}`);
          this.progress = { active: true, percent: 18, stage: "Extracting source audio", startedAt };
          // The clip has no audio clip of its own to render, so its part of
          // the source is extracted directly: the same window, at its speed.
          const sourceClip = requested.find(({ clip }) => clip.mediaRef === mediaRef)?.clip ?? requested[0].clip;
          const speed = Math.max(sourceClip.speed, 0.0001);
          const fps = this.ctx.timeline.fps;
          await extractAudioWav(sourcePath, inputPath, {
            sampleRate: 48_000,
            channels: 1,
            startSeconds: sourceClip.trimStartFrame / fps,
            durationSeconds: (sourceClip.durationFrames * speed) / fps,
            speed
          });
          startFrame = sourceClip.startFrame;
          durationSeconds = sourceClip.durationFrames / fps;
          sourceName = asset.name;
        } else {
          this.progress = { active: true, percent: 18, stage: "Rendering selected audio", startedAt };
          const mix = await renderAudioSelectionWav(
            this.ctx.timeline,
            this.ctx.manifest,
            (entry) => this.ctx.resolveMediaPath(entry.source),
            sourceClipIds,
            inputPath,
            { sampleRate: 48_000, channelLayout: "mono" }
          );
          startFrame = Math.max(0, Math.round(mix.timelineOffsetSeconds * this.ctx.timeline.fps));
          durationSeconds = mix.durationSeconds;
          sourceName = requested.length === 1
            ? this.ctx.manifest.entries.find((entry) => entry.id === requested[0].clip.mediaRef)?.name ?? sourceName
            : `${requested.length} selected clips`;
        }
      } else {
        const asset = this.ctx.asset(mediaRef!);
        const sourcePath = this.ctx.resolveMediaPath(asset.source);
        if (!sourcePath || !existsSync(sourcePath)) throw new ToolError(`Audio source is unavailable: ${asset.name}`);
        this.progress = { active: true, percent: 18, stage: "Extracting source audio", startedAt };
        await extractAudioWav(sourcePath, inputPath, { sampleRate: 48_000, channels: 1 });
        durationSeconds = asset.duration;
        sourceName = asset.name;
      }

      this.progress = { active: true, percent: 45, stage: "Cleaning audio with DeepFilterNet3", startedAt };
      const run = await runDeepFilterNet3(inputPath, processedPath, { runtimePath, modelPath, postFilter });
      this.progress = { active: true, percent: 76, stage: "Aligning cleaned audio", startedAt };
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await alignAudioWavDuration(processedPath, alignedPath, durationSeconds, { sampleRate: 48_000, channels: 1 });
      this.progress = { active: true, percent: 86, stage: "Saving cleaned audio", startedAt };
      await fs.copyFile(alignedPath, destination);
      const cleanDuration = Math.max(1 / this.ctx.timeline.fps, durationSeconds || 1 / this.ctx.timeline.fps);
      const durationFrames = Math.max(1, Math.round(cleanDuration * this.ctx.timeline.fps));

      this.progress = { active: true, percent: 93, stage: "Adding cleaned audio to timeline", startedAt };
      const result = await this.ctx.edit("Clean Audio with DeepFilterNet3", () => {
        const manifest = structuredClone(this.ctx.manifest);
        const entry: MediaManifestEntry = {
          id: cleanedId,
          name: `Cleaned - ${sourceName}`.slice(0, 96),
          type: "audio",
          source: { project: { relativePath: `${projectConstants.mediaDirectoryName}/${path.basename(destination)}` } },
          duration: cleanDuration,
          hasAudio: true
        };
        manifest.entries.push(entry);

        const timeline = structuredClone(this.ctx.timeline);
        const outputTrack = createTrack({ type: "audio" });
        const outputClip = createClip({
          mediaRef: entry.id,
          mediaType: "audio",
          sourceClipType: "audio",
          startFrame,
          durationFrames,
          trimStartFrame: 0,
          trimEndFrame: 0,
          generatedRole: "deepfilternet3-cleaned-audio"
        });
        outputTrack.clips.push(outputClip);
        timeline.tracks.push(outputTrack);
        if (replaceOriginal) {
          const sourceIds = new Set(sourceClipIds);
          for (const { clip } of allClips(timeline)) {
            if (sourceIds.has(clip.id)) clip.volume = 0;
          }
        }
        this.ctx.replaceManifest(manifest);
        this.ctx.replaceTimeline(timeline);
        return {
          engine: "DeepFilterNet3",
          mediaRef: entry.id,
          clipId: outputClip.id,
          trackIndex: timeline.tracks.length - 1,
          startFrame,
          durationFrames,
          sourceClipIds,
          replacedOriginal: replaceOriginal && sourceClipIds.length > 0,
          postFilter,
          runtimePath: run.runtimePath,
          modelPath: run.modelPath,
          elapsedMs: Date.now() - startedAt
        };
      });
      completed = true;
      return result;
    } catch (error) {
      await fs.rm(destination, { force: true }).catch(() => undefined);
      this.progress = {
        active: false,
        percent: 0,
        stage: error instanceof Error ? error.message : "Audio cleanup failed",
        startedAt
      };
      throw error;
    } finally {
      if (tempDirectory) await removeTempDirectory(tempDirectory);
      // Always leave polling in a stable terminal state, including when a
      // filesystem operation throws after the inference has completed.
      if (this.progress?.startedAt === startedAt) {
        this.progress = {
          active: false,
          percent: completed ? 100 : this.progress.percent,
          stage: completed ? "Audio cleanup complete" : this.progress.stage,
          startedAt
        };
      }
    }
  }

  async getStatus(args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return {
      ...(await getDeepFilterNet3Status({
        runtimePath: optionalString(args.runtimePath, "runtimePath"),
        modelPath: optionalString(args.modelPath, "modelPath"),
        verifyRuntime: args.verifyRuntime === true
      }))
    };
  }
}
