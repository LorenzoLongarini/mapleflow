import type { Clip, Timeline, Track } from "../../core/types.js";
import { clipEndFrame } from "../../core/timeline.js";
import { round } from "./run.js";

/**
 * A fade-out that meets a fading-in clip head-on at a butt cut is a
 * transition, not a dip to black: drop it so the crossfade hold below renders
 * the blend. Projects made with the older symmetric crossfade preset keep
 * working this way without data migration. A fade-out with nothing (or a
 * non-fading clip) after it stays a deliberate fade to black.
 */
export function effectiveExportClip(track: Track, clip: Clip): Clip {
  if (clip.fadeOutFrames <= 0 || clip.mediaType === "audio") return clip;
  const end = clipEndFrame(clip);
  const successor = track.clips.find((candidate) =>
    candidate.id !== clip.id &&
    candidate.mediaType !== "audio" &&
    candidate.startFrame === end &&
    candidate.fadeInFrames > 0
  );
  return successor ? { ...clip, fadeOutFrames: 0 } : clip;
}

/**
 * Frames a clip stays on screen past its end: the fade-in window of a clip
 * butted directly against it on the same track. Holding the outgoing clip
 * under that window renders the fade as a true crossfade; without it the
 * incoming clip would fade in from a black background. A clip with its own
 * fade-out keeps the classic dip-to-black instead.
 */
export function buttCrossfadeExtension(track: Track, clip: Clip): number {
  if (clip.mediaType === "audio" || clip.fadeOutFrames > 0) return 0;
  const end = clipEndFrame(clip);
  const successor = track.clips.find((candidate) =>
    candidate.id !== clip.id &&
    candidate.mediaType !== "audio" &&
    candidate.startFrame === end &&
    candidate.fadeInFrames > 0
  );
  return successor?.fadeInFrames ?? 0;
}

/**
 * Frames a clip is held on screen BEFORE its start: the fade-out window of a
 * clip butted directly against it. The incoming clip plays early underneath
 * while the outgoing one fades out on top, so a lone fade-out at a cut is a
 * crossfade rather than a dip to black. A clip with its own fade-in keeps
 * fading in from transparent instead (that pair is handled forward by
 * buttCrossfadeExtension after effectiveExportClip suppresses the fade-out).
 */
export function buttBackwardExtension(track: Track, clip: Clip): number {
  if (clip.mediaType === "audio" || clip.fadeInFrames > 0) return 0;
  const predecessor = track.clips.find((candidate) =>
    candidate.id !== clip.id &&
    candidate.mediaType !== "audio" &&
    clipEndFrame(candidate) === clip.startFrame &&
    candidate.fadeOutFrames > 0
  );
  return predecessor ? Math.min(predecessor.fadeOutFrames, clip.startFrame) : 0;
}

/**
 * Per-frame fade in/out for one segment layer. Layer timestamps are
 * segment-relative after the setpts rebase, but fade windows are defined in
 * clip-relative time and ffmpeg's fade filter rejects negative start times.
 * Shift the timestamps up to clip time, fade, then shift back so the layer
 * still lines up with the segment's background for overlay.
 */
export function fadeLayerFilter(timeline: Timeline, clip: Clip, segStart: number, segEnd: number): string {
  const fps = timeline.fps;
  const fades: string[] = [];
  if (clip.fadeInFrames > 0 && segStart - clip.startFrame < clip.fadeInFrames) {
    fades.push(`fade=t=in:st=0:d=${round(clip.fadeInFrames / fps)}:alpha=1`);
  }
  if (clip.fadeOutFrames > 0) {
    const fadeOutStartFrame = clipEndFrame(clip) - clip.fadeOutFrames;
    if (segEnd > fadeOutStartFrame) {
      fades.push(
        `fade=t=out:st=${round(Math.max(0, fadeOutStartFrame - clip.startFrame) / fps)}` +
        `:d=${round(clip.fadeOutFrames / fps)}:alpha=1`
      );
    }
  }
  if (fades.length === 0) return "";
  const shiftSeconds = round((segStart - clip.startFrame) / fps);
  const pre = shiftSeconds > 0 ? `setpts=PTS+${shiftSeconds}/TB,` : "";
  const post = shiftSeconds > 0 ? `,setpts=PTS-${shiftSeconds}/TB` : "";
  return `${pre}${fades.join(",")}${post},`;
}
