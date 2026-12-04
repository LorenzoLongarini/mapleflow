import * as z from "zod/v4";
import { readAppSettings, writeAppSettings } from "../../app/appSettings.js";
import { readPreset } from "../../app/presets.js";
import { detectSilence, silenceDefaults, type SilenceSettings } from "../../media/silence.js";
import {
  getWhisperDownloadProgress,
  listWhisperModels,
  SpeechModelMissingError,
  startWhisperModelDownload,
  type WhisperModelStatus
} from "../../media/whisperServer.js";
import { formatTranscript } from "../format.js";
import { silenceSettings } from "../schemas.js";
import type { ToolArgs, Toolkit } from "../toolkit.js";

export function registerAudioTools(tools: Toolkit): void {
  const { session } = tools;

  tools.read(
    "get_transcript",
    "Transcribes speech locally. Pass a mediaRef for a source file, or clipIds for what those timeline clips play. "
      + "Segments are rows of [startSeconds, endSeconds, text]; use format 'text' when only the words matter. "
      + "`words: true` returns one row per spoken word, for captions that show a word at a time.",
    {
      mediaRef: z.string().optional(),
      clipIds: z.array(z.string()).optional(),
      language: z.string().optional().describe("ISO code such as 'it'; detected when omitted."),
      startSeconds: z.number().min(0).optional(),
      durationSeconds: z.number().positive().optional(),
      words: z.boolean().optional(),
      format: z.enum(["segments", "text"]).optional()
    },
    async (args) => {
      const { format, ...request } = args;
      try {
        return formatTranscript(await session.getTranscript(request), format as "segments" | "text" | undefined);
      } catch (error) {
        if (error instanceof SpeechModelMissingError) throw new Error(await speechModelChoice());
        throw error;
      }
    }
  );

  tools.read(
    "measure_loudness",
    "Measures how loud timeline clips play, with their volume, fades and speed applied: one row per clip of "
      + "[clipId, loudnessLufs, peakDb], null where there is too little sound. Use it to even out voices recorded at "
      + "different levels and to set music against speech, then measure again. To move a clip by N dB multiply its "
      + "volume by 10^(N/20). A video clip is measured through its linked audio.",
    { clipIds: z.array(z.string()).min(1).max(80) },
    (args) => session.measureLoudness(args)
  );

  tools.read(
    "detect_silence",
    "Finds pauses in a clip or a media file as [start, end] ranges in seconds of the source, changing nothing. "
      + "To cut them, pass the ranges to ripple_delete_ranges with the same clipId and units 'seconds'. How tight "
      + "a cut feels is the user's taste: say what would go, and adjust the settings when they ask.",
    {
      clipId: z.string().optional(),
      mediaRef: z.string().optional(),
      preset: z.string().optional().describe("Preset id whose saved silence settings to start from."),
      ...silenceSettings
    },
    async (args) => {
      const target = silenceTarget(tools, args);
      const saved = args.preset ? (await readPreset(args.preset as string)).silence ?? {} : {};
      const given = Object.fromEntries(
        Object.keys(silenceSettings).filter((key) => args[key] !== undefined).map((key) => [key, args[key]])
      ) as SilenceSettings;
      const settings = { ...saved, ...given };
      const found = await detectSilence(target.path, {
        ...settings,
        startSeconds: target.startSeconds,
        durationSeconds: target.durationSeconds
      });
      const seconds = (value: number) => Math.round(value * 100) / 100;
      const lengths = found.ranges.map((range) => range.end - range.start);
      return {
        units: "seconds",
        ranges: found.ranges.map((range) => [range.start, range.end]),
        silentSeconds: seconds(lengths.reduce((total, length) => total + length, 0)),
        ...(target.durationSeconds !== undefined ? { ofSeconds: seconds(target.durationSeconds) } : {}),
        ...(lengths.length > 0 ? { longestSeconds: seconds(Math.max(...lengths)) } : {}),
        // What was actually applied, so the cut can be described and tuned.
        settings: { ...silenceDefaults, ...settings, thresholdDb: found.thresholdDb },
        ...(found.note ? { note: found.note } : {})
      };
    }
  );

  tools.edit(
    "speech_models",
    "Manages the local speech-to-text model used by get_transcript. Which model to download is the user's "
      + "decision: list the options and ask before downloading. Actions: 'list', 'download' (starts in the background "
      + "and selects the model), 'status' (download progress), 'select' (switch to an installed model).",
    {
      action: z.enum(["list", "download", "status", "select"]),
      model: z.string().optional().describe("Model id, for download and select.")
    },
    async (args) => {
      const model = args.model as string | undefined;
      switch (args.action) {
        case "list":
          return speechModelList();
        case "status":
          return downloadStatus();
        case "download": {
          if (!model) throw new Error("Pass the model id to download.");
          startWhisperModelDownload(model);
          await writeAppSettings({ whisperModel: model });
          return downloadStatus();
        }
        default: {
          if (!model) throw new Error("Pass the model id to select.");
          const models = await listWhisperModels();
          const chosen = models.find((candidate) => candidate.id === model);
          if (!chosen) throw new Error(`Unknown speech model: ${model}`);
          if (!chosen.installed) throw new Error(`${chosen.name} is not installed yet. Download it first.`);
          await writeAppSettings({ whisperModel: model });
          return { selected: model };
        }
      }
    }
  );

  tools.edit(
    "clean_audio",
    "Removes background noise from the audio of clips (or a media asset) with DeepFilterNet. The cleaned audio is "
      + "placed on a new audio track in sync, and the original clips are muted unless replaceOriginal is false.",
    {
      clipIds: z.array(z.string()).optional(),
      mediaRef: z.string().optional(),
      postFilter: z.boolean().optional().describe("Stronger suppression, at some cost to naturalness."),
      replaceOriginal: z.boolean().optional()
    },
    (args) => session.cleanAudio(args)
  );
}

interface SilenceTarget {
  path: string;
  startSeconds?: number;
  durationSeconds?: number;
}

function silenceTarget(tools: Toolkit, args: ToolArgs): SilenceTarget {
  const { session } = tools;
  if ((args.clipId === undefined) === (args.mediaRef === undefined)) {
    throw new Error("Pass exactly one of clipId or mediaRef.");
  }
  const media = session.getMedia().entries as Array<Record<string, unknown>>;
  const mediaPath = (mediaRef: unknown): string => {
    const entry = media.find((candidate) => candidate.id === mediaRef);
    if (!entry) throw new Error(`Media asset not found: ${String(mediaRef)}`);
    if (entry.status !== "online" || typeof entry.resolvedPath !== "string") {
      throw new Error(`The file for '${String(entry.name)}' is offline. Relink it first.`);
    }
    return entry.resolvedPath;
  };

  if (args.mediaRef !== undefined) {
    // The length lets a pause that runs to the end of the file be reported.
    const duration = media.find((candidate) => candidate.id === args.mediaRef)?.duration;
    return {
      path: mediaPath(args.mediaRef),
      ...(typeof duration === "number" && duration > 0 ? { durationSeconds: duration } : {})
    };
  }

  const timeline = session.getTimeline();
  const fps = timeline.fps as number;
  for (const track of timeline.tracks as Array<{ clips: Array<Record<string, unknown>> }>) {
    const clip = track.clips.find((candidate) => candidate.id === args.clipId);
    if (!clip) continue;
    const speed = (clip.speed as number | undefined) ?? 1;
    return {
      path: mediaPath(clip.mediaRef),
      startSeconds: ((clip.trimStartFrame as number | undefined) ?? 0) / fps,
      durationSeconds: ((clip.durationFrames as number) * speed) / fps
    };
  }
  throw new Error(`Clip not found: ${String(args.clipId)}`);
}

async function speechModelList(): Promise<Record<string, unknown>> {
  const settings = await readAppSettings();
  const models = await listWhisperModels(settings.whisperModel);
  return { selected: settings.whisperModel, models: models.map(describeModel) };
}

function describeModel(model: WhisperModelStatus): Record<string, unknown> {
  const described: Record<string, unknown> = {
    id: model.id,
    name: model.name,
    sizeMB: Math.round(model.sizeBytes / 1024 ** 2),
    installed: model.installed,
    note: model.note
  };
  if (model.recommended) described.recommended = true;
  return described;
}

function downloadStatus(): Record<string, unknown> {
  const progress = getWhisperDownloadProgress();
  const status: Record<string, unknown> = { state: progress.state };
  if (progress.modelId) status.model = progress.modelId;
  if (progress.state === "downloading" || progress.state === "verifying") status.percent = progress.percent;
  if (progress.message) status.message = progress.message;
  return status;
}

/**
 * What get_transcript answers when no usable model is installed. It is phrased
 * for the assistant: the model is a download of up to several gigabytes, so the
 * user chooses it - an assistant must not start one on its own.
 */
async function speechModelChoice(): Promise<string> {
  const settings = await readAppSettings();
  const models = await listWhisperModels(settings.whisperModel);
  const progress = getWhisperDownloadProgress();
  if (progress.state === "downloading" || progress.state === "verifying") {
    return `The speech model '${progress.modelId}' is still downloading (${progress.percent}%). `
      + "Check speech_models with action 'status' and transcribe again when it is complete.";
  }

  const installed = models.filter((model) => model.installed);
  if (installed.length > 0) {
    return `The selected speech model '${settings.whisperModel}' is not installed, but these are: `
      + `${installed.map((model) => model.id).join(", ")}. Ask the user whether to use one of them `
      + "(speech_models action 'select') or to download the selected one (action 'download').";
  }

  const options = models
    .map((model) => {
      const size = model.sizeBytes >= 1024 ** 3
        ? `${(model.sizeBytes / 1024 ** 3).toFixed(1)} GB`
        : `${Math.round(model.sizeBytes / 1024 ** 2)} MB`;
      return `- ${model.id} (${size})${model.recommended ? " - recommended" : ""}: ${model.note}`;
    })
    .join("\n");
  return "No speech model is installed, so nothing was transcribed. Transcription runs locally and needs a one-time "
    + "model download. Do not choose for the user: show them these options and ask which one they want.\n"
    + `${options}\n`
    + "Then call speech_models with action 'download' and that id, wait until action 'status' reports it complete, "
    + "and transcribe again.";
}
