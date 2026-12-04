import { clampClip } from "./clipEdits.js";
import type { Clip, KeyframeTrack, Timeline } from "./types.js";

/**
 * Plays the whole edit faster (factor above 1) or slower. Every boundary moves
 * to round(frame / factor), so clips that touched still touch and a caption
 * stays on its word. Footage and sound get the speed at which they show exactly
 * the source they showed before: a cut never lets removed material back in.
 */
export function retimeTimeline(timeline: Timeline, factor: number): void {
  const scaled = (frame: number) => Math.round(frame / factor);
  for (const track of timeline.tracks) {
    let earliestStart = 0;
    for (const clip of [...track.clips].sort((a, b) => a.startFrame - b.startFrame)) {
      const lengthBefore = clip.durationFrames;
      const sourceFrames = lengthBefore * clip.speed;
      // A clip squeezed to nothing keeps one frame, and its neighbour starts after it.
      const start = Math.max(scaled(clip.startFrame), earliestStart);
      const end = Math.max(start + 1, scaled(clip.startFrame + lengthBefore));
      clip.startFrame = start;
      clip.durationFrames = end - start;
      if (clip.mediaType === "video" || clip.mediaType === "audio") {
        clip.speed = Number((sourceFrames / clip.durationFrames).toFixed(6));
      }
      const within = (frame: number) => Math.min(clip.durationFrames, Math.round((frame * clip.durationFrames) / lengthBefore));
      clip.fadeInFrames = within(clip.fadeInFrames);
      clip.fadeOutFrames = within(clip.fadeOutFrames);
      for (const animation of animationsOf(clip)) {
        // Two keyframes that land on one frame: the later one is what the clip arrives at.
        const byFrame = new Map(animation.keyframes.map((keyframe) => [within(keyframe.frame), keyframe]));
        animation.keyframes = [...byFrame].sort(([a], [b]) => a - b).map(([frame, keyframe]) => ({ ...keyframe, frame }));
      }
      clampClip(clip);
      earliestStart = end;
    }
  }
}

function animationsOf(clip: Clip): KeyframeTrack<unknown>[] {
  const animations: Array<KeyframeTrack<unknown> | undefined> = [
    clip.opacityTrack, clip.positionTrack, clip.scaleTrack, clip.rotationTrack, clip.cropTrack, clip.volumeTrack
  ];
  return animations.filter((animation) => animation !== undefined);
}
