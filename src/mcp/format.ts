/**
 * Shapes the editor's payloads for a model reader. The interactive UI wants
 * self-describing objects; an assistant pays for every repeated key, so the
 * MCP surface uses positional rows with the column names stated once.
 */

type Json = Record<string, unknown>;

export const clipColumns = ["id", "mediaRef", "startFrame", "durationFrames", "props"] as const;
export const segmentColumns = ["startSeconds", "endSeconds", "text"] as const;

export interface TimelineView {
  detail?: "full" | "summary";
  trackIndexes?: number[];
}

export function formatTimeline(payload: Json, view: TimelineView = {}): Json {
  const tracks = (payload.tracks as Json[]).map((track, index) => ({ track, index }));
  const selected = view.trackIndexes
    ? tracks.filter(({ index }) => view.trackIndexes!.includes(index))
    : tracks;
  const summary = view.detail === "summary";

  const result: Json = {
    fps: payload.fps,
    width: payload.width,
    height: payload.height,
    backgroundColor: payload.backgroundColor,
    totalFrames: payload.totalFrames
  };
  if (payload.settingsConfigured === false) result.settingsConfigured = false;
  if (payload.window) result.window = payload.window;
  if (!summary) result.clipColumns = clipColumns;
  result.tracks = selected.map(({ track, index }) => (summary ? summariseTrack(track, index) : formatTrack(track, index)));
  return result;
}

function formatTrack(track: Json, index: number): Json {
  const { clips, captionGroups, ...rest } = track;
  const result: Json = { index, ...rest, clips: (clips as Json[]).map((clip) => clipRow(clip, track.type as string)) };
  if (Array.isArray(captionGroups) && captionGroups.length > 0) result.captionGroups = captionGroups;
  return result;
}

function summariseTrack(track: Json, index: number): Json {
  const clips = track.clips as Json[];
  const result: Json = {
    index,
    id: track.id,
    type: track.type,
    label: track.label,
    clipCount: (track.totalClips as number | undefined) ?? clips.length
  };
  if (track.muted) result.muted = true;
  if (track.hidden) result.hidden = true;
  if (clips.length > 0) {
    result.frameRange = [
      Math.min(...clips.map((clip) => clip.startFrame as number)),
      Math.max(...clips.map((clip) => (clip.startFrame as number) + (clip.durationFrames as number)))
    ];
  }
  if (Array.isArray(track.captionGroups) && track.captionGroups.length > 0) {
    result.captionGroups = (track.captionGroups as Json[]).map(({ captionGroupId, clipCount, frameRange }) => ({
      captionGroupId,
      clipCount,
      frameRange
    }));
  }
  return result;
}

function clipRow(clip: Json, trackType: string): unknown[] {
  const { id, mediaRef, startFrame, durationFrames, mediaType, ...props } = clip;
  const type = (mediaType as string | undefined) ?? "video";
  // A clip is normally the same kind as its lane; only the exceptions are spelled out.
  if (type !== trackType) props.mediaType = type;
  // Text clips carry a synthetic media reference that no tool accepts.
  const reference = type === "text" && !props.captionGroupId ? null : mediaRef;
  const row: unknown[] = [id, reference, startFrame, durationFrames];
  if (Object.keys(props).length > 0) row.push(props);
  return row;
}

export interface MediaFilter {
  type?: string;
  folderId?: string;
  query?: string;
}

export function formatMedia(payload: Json, filter: MediaFilter = {}): Json {
  const query = filter.query?.trim().toLowerCase();
  const entries = (payload.entries as Json[])
    .filter((entry) => !filter.type || entry.type === filter.type)
    .filter((entry) => !filter.folderId || entry.folderId === filter.folderId)
    .filter((entry) => !query || String(entry.name).toLowerCase().includes(query))
    .map(formatMediaEntry);
  const result: Json = { entries };
  const folders = payload.folders as Json[] | undefined;
  if (folders && folders.length > 0) result.folders = folders;
  return result;
}

export function formatMediaEntry(entry: Json): Json {
  const result: Json = { id: entry.id, name: entry.name, type: entry.type };
  if (typeof entry.duration === "number" && entry.type !== "image") result.durationSeconds = round(entry.duration, 2);
  if (entry.sourceWidth && entry.sourceHeight) {
    result.width = entry.sourceWidth;
    result.height = entry.sourceHeight;
  }
  if (typeof entry.sourceFPS === "number") result.fps = round(entry.sourceFPS, 2);
  if (entry.type === "video") result.hasAudio = Boolean(entry.hasAudio);
  if (entry.animated) result.animated = true;
  if (entry.folderId) result.folderId = entry.folderId;
  const prompt = (entry.generationInput as Json | undefined)?.prompt;
  if (prompt) result.prompt = prompt;
  if (Array.isArray(entry.transcriptSegments)) result.transcriptSegments = entry.transcriptSegments.length;
  if (entry.resolvedPath) result.path = entry.resolvedPath;
  if (entry.status === "offline") result.offline = true;
  return result;
}

export function formatTranscript(result: Json, format: "segments" | "text" = "segments"): Json {
  const formatted: Json = { language: result.language };
  if (result.mediaRef) formatted.mediaRef = result.mediaRef;
  if (Array.isArray(result.clipIds) && result.clipIds.length > 0) formatted.clipIds = result.clipIds;
  // Segment times count from the start of the transcribed audio; these two say
  // where that start sits in the source file and on the timeline.
  if (result.startSeconds) formatted.startSeconds = round(result.startSeconds as number, 2);
  if (result.timelineOffsetSeconds) formatted.timelineOffsetSeconds = round(result.timelineOffsetSeconds as number, 2);

  if (format === "text") {
    formatted.text = result.fullText;
    return formatted;
  }
  formatted.segmentColumns = segmentColumns;
  formatted.segments = (result.segments as Array<{ start: number; end: number; text: string }>).map((segment) => [
    round(segment.start, 2),
    round(segment.end, 2),
    segment.text
  ]);
  return formatted;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
