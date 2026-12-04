import type { AppSettings } from "../app/appSettings.js";
import { extractAudioChunks, type AudioChunk } from "./audioChunks.js";
import { readCachedTranscript, transcriptCachePath, writeCachedTranscript } from "./transcriptCache.js";

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface TranscriptResult {
  language?: string;
  segments: TranscriptSegment[];
  fullText: string;
}

interface WhisperVerboseResponse {
  language?: string;
  text?: string;
  segments?: Array<{ start?: number; end?: number; text?: string }>;
  /** OpenAI-compatible servers answer a word-timing request here. */
  words?: Array<{ start?: number; end?: number; word?: string }>;
}

/**
 * Transcribe with any OpenAI-compatible Whisper endpoint
 * (/v1/audio/transcriptions): whisper.cpp server, faster-whisper-server,
 * LM Studio, or the OpenAI API itself. This keeps the Windows build free of
 * native ML dependencies while still allowing fully local transcription.
 */
export async function transcribeWithWhisper(
  filePath: string,
  language: string | undefined,
  options: { startSeconds?: number; durationSeconds?: number; words?: boolean },
  settings: Pick<AppSettings, "whisperEndpoint" | "whisperModel">,
  onProgress?: (completed: number, total: number, message: string) => void
): Promise<TranscriptResult> {
  const cachePath = await transcriptCachePath({
    filePath,
    startSeconds: options.startSeconds,
    durationSeconds: options.durationSeconds,
    language,
    endpoint: settings.whisperEndpoint,
    model: settings.whisperModel,
    words: options.words
  });
  const cached = await readCachedTranscript<TranscriptResult>(cachePath);
  if (cached) return cached;

  const endpoint = settings.whisperEndpoint === "local"
    ? await (await import("./whisperServer.js")).ensureWhisperServer(settings.whisperModel)
    : settings.whisperEndpoint;
  const endpoints = whisperEndpoints(endpoint);
  const apiKey = process.env.WHISPER_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim();
  // WAV is understood by OpenAI-compatible services and whisper.cpp alike.
  const chunks = await extractAudioChunks(filePath, options);

  const merged: TranscriptSegment[] = [];
  let detectedLanguage: string | undefined;
  for (const [index, chunk] of chunks.entries()) {
    onProgress?.(index, chunks.length, `Transcribing audio part ${index + 1} of ${chunks.length}…`);
    const response = await postWhisperChunk(endpoints, chunk, settings.whisperModel, language, apiKey, options.words === true);
    const parsed = (await response.json()) as WhisperVerboseResponse;
    // 16 kHz mono 16-bit PCM is 32 000 bytes per second after the 44-byte header.
    const chunkDurationSeconds = Math.max(0.1, (chunk.data.length - 44) / 32_000);
    detectedLanguage ??= parsed.language;
    const wordRows = options.words && Array.isArray(parsed.words) && parsed.words.length > 0
      ? parsed.words.map((word) => ({ start: word.start, end: word.end, text: word.word }))
      : undefined;
    const segments = wordRows
      ?? (Array.isArray(parsed.segments) && parsed.segments.length > 0
        ? parsed.segments
        : parsed.text
          ? [{ start: 0, end: 300, text: parsed.text }]
          : []);
    for (const segment of segments) {
      merged.push({
        start: round(chunk.offsetSeconds + Number(segment.start ?? 0)),
        end: round(chunk.offsetSeconds + Math.min(chunkDurationSeconds, Number(segment.end ?? segment.start ?? 0))),
        text: String(segment.text ?? "").trim()
      });
    }
    onProgress?.(index + 1, chunks.length, `Transcribed audio part ${index + 1} of ${chunks.length}.`);
  }

  const kept = options.words ? joinWordPieces(merged) : merged;
  const transcript: TranscriptResult = {
    language: detectedLanguage ?? language,
    segments: kept.filter((segment) => segment.text),
    fullText: merged.map((segment) => segment.text).filter(Boolean).join(" ")
  };
  await writeCachedTranscript(cachePath, transcript);
  return transcript;
}

export async function checkWhisperEndpoint(endpoint: string): Promise<{ endpoint: string; mode: "openai" | "whisperCpp" }> {
  if (endpoint === "local") {
    const { ensureWhisperServer } = await import("./whisperServer.js");
    const localEndpoint = await ensureWhisperServer();
    return { endpoint: `${localEndpoint}/inference`, mode: "whisperCpp" };
  }
  const candidates = whisperEndpoints(endpoint);
  for (const candidate of candidates) {
    try {
      const response = await fetch(candidate.url, { method: "OPTIONS", signal: AbortSignal.timeout(5_000) });
      // A response other than 404 demonstrates that the server recognizes the route.
      if (response.status !== 404) return { endpoint: candidate.url, mode: candidate.mode };
    } catch { /* Try the compatible route next. */ }
  }
  throw new Error(`No compatible Whisper endpoint responded at ${endpoint}. Start a local server or use its full /v1/audio/transcriptions or /inference URL.`);
}

function whisperEndpoints(rawEndpoint: string): Array<{ url: string; mode: "openai" | "whisperCpp" }> {
  const base = rawEndpoint.trim().replace(/\/+$/, "");
  if (!base) throw new Error("Enter a Whisper server URL first.");
  if (/\/v1\/audio\/transcriptions$/i.test(base)) return [{ url: base, mode: "openai" }];
  if (/\/inference$/i.test(base)) return [{ url: base, mode: "whisperCpp" }];
  return [
    { url: `${base}/v1/audio/transcriptions`, mode: "openai" },
    { url: `${base}/inference`, mode: "whisperCpp" }
  ];
}

async function postWhisperChunk(
  endpoints: Array<{ url: string; mode: "openai" | "whisperCpp" }>,
  chunk: AudioChunk,
  model: string,
  language: string | undefined,
  apiKey: string | undefined,
  words = false
): Promise<Response> {
  let lastFailure = "";
  for (const endpoint of endpoints) {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(chunk.data)], { type: "audio/wav" }), "audio.wav");
    if (endpoint.mode === "openai") form.append("model", model);
    form.append("response_format", "verbose_json");
    if (language) form.append("language", language);
    if (words && endpoint.mode === "openai") {
      form.append("timestamp_granularities[]", "word");
    } else if (words) {
      // whisper.cpp: the shortest segments it can make, never cut inside a word.
      form.append("max_len", "1");
      form.append("split_on_word", "true");
    }
    try {
      const response = await fetch(endpoint.url, {
        method: "POST",
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
        body: form
      });
      if (response.ok) return response;
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      lastFailure = `${endpoint.url} returned ${response.status}. ${detail}`.trim();
      // A 404 means this server exposes the alternative compatible route.
      if (response.status !== 404) throw new Error(lastFailure);
    } catch (error) {
      if (error instanceof Error && !/returned 404/.test(error.message)) {
        throw new Error(`Whisper connection failed: ${error.message}`);
      }
    }
  }
  throw new Error(`Whisper endpoint is not compatible. ${lastFailure}`.trim());
}

/**
 * Word timing arrives as one row per piece of text the model emitted. Most are
 * whole words, but punctuation can come on its own and a word after an
 * apostrophe can be split from what precedes it ("l'" + "ha"). A caption shows
 * one row at a time, so those pieces are put back with their word.
 */
export function joinWordPieces(pieces: TranscriptSegment[]): TranscriptSegment[] {
  const words: TranscriptSegment[] = [];
  for (const piece of pieces) {
    const text = piece.text.trim();
    if (!text) continue;
    const previous = words.at(-1);
    const closesPrevious = /^[\p{P}\p{S}]+$/u.test(text) && !/^[\p{Ps}\p{Pi}\u00BF\u00A1]/u.test(text);
    const previousIsOpen = previous !== undefined && /['\u2019\p{Ps}\p{Pi}\u00BF\u00A1]$/u.test(previous.text);
    if (previous && (closesPrevious || previousIsOpen)) {
      previous.text += text;
      previous.end = Math.max(previous.end, piece.end);
    } else {
      words.push({ start: piece.start, end: piece.end, text });
    }
  }
  return words;
}

function round(value: number): number {
  return Math.round(Math.max(0, value) * 1000) / 1000;
}
