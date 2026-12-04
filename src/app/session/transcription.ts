import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ToolError } from "../../core/errors.js";
import { removeTempDirectory } from "../../core/files.js";
import { allClips, resolveSelectedAudioClipIds } from "../../core/tracks.js";
import { renderAudioSelectionWav } from "../../media/ffmpeg/audio.js";
import { optionalNumber, optionalString, stringArray, stringValue } from "./args.js";
import type { SessionContext } from "./context.js";
import type { JobProgress } from "./progress.js";

export class Transcriber {
  private progress: JobProgress | null = null;

  constructor(private readonly ctx: SessionContext) {}

  getProgress(): JobProgress | { active: false; percent?: number; stage?: string } {
    return this.progress ?? { active: false };
  }

  async run(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestedClipIds = args.clipIds === undefined ? [] : stringArray(args.clipIds, "clipIds");
    const mediaRef = args.mediaRef === undefined ? undefined : stringValue(args.mediaRef, "mediaRef");
    if (!mediaRef && requestedClipIds.length === 0) throw new ToolError("Pass mediaRef or one or more clipIds.");
    const language = optionalString(args.language, "language");
    const startSeconds = optionalNumber(args.startSeconds, "startSeconds");
    const durationSeconds = optionalNumber(args.durationSeconds, "durationSeconds");
    if (args.words !== undefined && typeof args.words !== "boolean") throw new ToolError("words must be true or false");
    const words = args.words === true;
    if (startSeconds !== undefined && startSeconds < 0) throw new ToolError("startSeconds must be >= 0");
    if (durationSeconds !== undefined && durationSeconds <= 0) throw new ToolError("durationSeconds must be > 0");
    const startedAt = Date.now();
    this.progress = { active: true, percent: 2, stage: "Preparing selected audio", startedAt };
    let temporaryDirectory: string | undefined;
    let filePath: string;
    let timelineOffsetSeconds = 0;
    let transcribedClipIds: string[] = [];
    let preparedTimelineMix = false;
    let effectiveStartSeconds = startSeconds;
    let effectiveDurationSeconds = durationSeconds;
    try {
      if (requestedClipIds.length > 0) {
        const requested = allClips(this.ctx.timeline).filter(({ clip }) => requestedClipIds.includes(clip.id)).map(({ clip }) => clip);
        if (requested.length === 0) throw new ToolError("None of the selected timeline clips exists.");
        const audioIds = resolveSelectedAudioClipIds(this.ctx.timeline, requestedClipIds);
        if (audioIds.length === 0 && mediaRef) {
          const asset = this.ctx.asset(mediaRef);
          const resolved = this.ctx.resolveMediaPath(asset.source);
          if (!resolved) throw new ToolError("Media file path not available for transcription.");
          filePath = resolved;
          const sourceClip = requested.find((clip) => clip.mediaRef === mediaRef) ?? requested[0];
          effectiveStartSeconds = sourceClip.trimStartFrame / this.ctx.timeline.fps;
          effectiveDurationSeconds = (sourceClip.durationFrames * Math.max(sourceClip.speed, 0.0001)) / this.ctx.timeline.fps;
          timelineOffsetSeconds = sourceClip.startFrame / this.ctx.timeline.fps;
        } else {
          temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-audio-group-"));
          filePath = path.join(temporaryDirectory, "selection.wav");
          const mix = await renderAudioSelectionWav(
            this.ctx.timeline,
            this.ctx.manifest,
            (entry) => this.ctx.resolveMediaPath(entry.source),
            audioIds,
            filePath
          );
          timelineOffsetSeconds = mix.timelineOffsetSeconds;
          transcribedClipIds = mix.clipIds;
          preparedTimelineMix = true;
        }
        this.progress = { active: true, percent: 12, stage: "Audio group ready", startedAt };
      } else {
        const asset = this.ctx.asset(mediaRef!);
        const resolved = this.ctx.resolveMediaPath(asset.source);
        if (!resolved) throw new ToolError("Media file path not available for transcription.");
        filePath = resolved;
      }
      const { readAppSettings } = await import("../appSettings.js");
      const settings = await readAppSettings();
      const { transcribeWithWhisper } = await import("../../media/whisper.js");
      const result = await transcribeWithWhisper(
        filePath,
        language,
        preparedTimelineMix ? { words } : { startSeconds: effectiveStartSeconds, durationSeconds: effectiveDurationSeconds, words },
        settings,
        (completed, total, message) => {
          const percent = 15 + Math.round((completed / Math.max(1, total)) * 80);
          this.progress = { active: true, percent, stage: message, startedAt };
        }
      );
      this.progress = { active: false, percent: 100, stage: "Transcription complete", startedAt };
      return {
        mediaRef: mediaRef ?? null,
        clipIds: transcribedClipIds,
        timelineOffsetSeconds,
        startSeconds: effectiveStartSeconds ?? 0,
        durationSeconds: effectiveDurationSeconds,
        language: result.language,
        fullText: result.fullText,
        segments: result.segments,
        segmentCount: result.segments.length,
        note: `Local transcription with ${settings.whisperModel}.`
      };
    } catch (error) {
      this.progress = { active: false, percent: 0, stage: error instanceof Error ? error.message : "Transcription failed", startedAt };
      throw error;
    } finally {
      if (temporaryDirectory) await removeTempDirectory(temporaryDirectory);
    }
  }
}
