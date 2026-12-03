import assert from "node:assert/strict";
import test from "node:test";
import { clearLinkedRegion, clearRegion, rippleDeleteLinkedRanges } from "../src/core/clipEdits.js";
import { clipEndFrame } from "../src/core/timeline.js";
import { createClip, createTimeline, createTrack, createTransform, type Timeline } from "../src/core/types.js";

/** A talking-head edit: a title track, the footage with its linked audio, and a music lane. */
function vlogTimeline(): Timeline {
  return createTimeline({
    fps: 30,
    tracks: [
      createTrack({
        id: "titles",
        type: "text",
        clips: [
          createClip({ id: "intro", mediaRef: "text:intro", mediaType: "text", startFrame: 20, durationFrames: 30 }),
          createClip({ id: "aside", mediaRef: "text:aside", mediaType: "text", startFrame: 110, durationFrames: 30 }),
          createClip({ id: "outro", mediaRef: "text:outro", mediaType: "text", startFrame: 200, durationFrames: 60 })
        ]
      }),
      createTrack({
        id: "footage",
        type: "video",
        clips: [createClip({ id: "take", mediaRef: "take", mediaType: "video", startFrame: 0, durationFrames: 300, linkGroupId: "take-link" })]
      }),
      createTrack({
        id: "voice",
        type: "audio",
        clips: [createClip({ id: "take-audio", mediaRef: "take", mediaType: "audio", startFrame: 0, durationFrames: 300, linkGroupId: "take-link" })]
      }),
      createTrack({
        id: "music",
        type: "audio",
        clips: [
          createClip({ id: "bed", mediaRef: "song", mediaType: "audio", startFrame: 0, durationFrames: 300 }),
          createClip({ id: "sting", mediaRef: "sting", mediaType: "audio", startFrame: 300, durationFrames: 30 })
        ]
      })
    ]
  });
}

function spans(timeline: Timeline, trackId: string): Array<[string, number, number]> {
  const track = timeline.tracks.find((candidate) => candidate.id === trackId)!;
  return track.clips.map((clip) => [clip.id, clip.startFrame, clipEndFrame(clip)]);
}

test("a ripple delete carries titles with the cut, removes what lay inside it and never cuts a music bed", () => {
  const timeline = vlogTimeline();
  const result = rippleDeleteLinkedRanges(timeline, 1, [{ start: 100, end: 150 }]);

  assert.equal(result.removedFrames, 50);
  assert.deepEqual(spans(timeline, "footage").map(([, start, end]) => [start, end]), [[0, 100], [100, 250]]);
  assert.deepEqual(spans(timeline, "voice").map(([, start, end]) => [start, end]), [[0, 100], [100, 250]]);

  // The title before the cut stays, the one over the removed words goes with
  // them, and the one after it is still over the same sentence.
  assert.deepEqual(spans(timeline, "titles"), [["intro", 20, 50], ["outro", 150, 210]]);
  assert.deepEqual(result.removedClipIds, ["aside"]);

  // The song spans the cut: it is neither cut nor moved, and the sting that
  // follows it stays behind it instead of sliding underneath.
  assert.deepEqual(spans(timeline, "music"), [["bed", 0, 300], ["sting", 300, 330]]);
  assert.deepEqual(result.followedTrackIndexes, [0]);
});

test("a ripple delete leaves other tracks alone when asked to, or when their sync lock is off", () => {
  const kept = vlogTimeline();
  const result = rippleDeleteLinkedRanges(kept, 1, [{ start: 100, end: 150 }], { otherTracks: "keep" });
  assert.deepEqual(spans(kept, "titles"), [["intro", 20, 50], ["aside", 110, 140], ["outro", 200, 260]]);
  assert.deepEqual(result.removedClipIds, []);
  assert.deepEqual(result.followedTrackIndexes, []);
  // The linked audio is part of the footage, not "another track".
  assert.deepEqual(spans(kept, "voice").map(([, start, end]) => [start, end]), [[0, 100], [100, 250]]);

  const unlocked = vlogTimeline();
  unlocked.tracks[0].syncLocked = false;
  rippleDeleteLinkedRanges(unlocked, 1, [{ start: 100, end: 150 }]);
  assert.deepEqual(spans(unlocked, "titles"), [["intro", 20, 50], ["aside", 110, 140], ["outro", 200, 260]]);
});

test("several removed ranges move a later clip by everything removed before it", () => {
  const timeline = vlogTimeline();
  rippleDeleteLinkedRanges(timeline, 1, [{ start: 60, end: 80 }, { start: 150, end: 190 }]);
  // "aside" started after the first range only; "outro" after both.
  assert.deepEqual(spans(timeline, "titles"), [["intro", 20, 50], ["aside", 90, 120], ["outro", 140, 200]]);
});

test("overwriting part of a video takes the same frames out of its linked audio", () => {
  const timeline = vlogTimeline();
  clearLinkedRegion(timeline, 1, 100, 150);

  assert.deepEqual(spans(timeline, "footage").map(([, start, end]) => [start, end]), [[0, 100], [150, 300]]);
  assert.deepEqual(spans(timeline, "voice").map(([, start, end]) => [start, end]), [[0, 100], [150, 300]]);
  // Unlinked audio on another lane is not part of the overwritten clip.
  assert.deepEqual(spans(timeline, "music"), [["bed", 0, 300], ["sting", 300, 330]]);

  // Each half is its own video/audio pair: deleting one must not take the other.
  const [leftVideo, rightVideo] = timeline.tracks[1].clips;
  const [leftAudio, rightAudio] = timeline.tracks[2].clips;
  assert.equal(leftVideo.linkGroupId, leftAudio.linkGroupId);
  assert.equal(rightVideo.linkGroupId, rightAudio.linkGroupId);
  assert.notEqual(leftVideo.linkGroupId, rightVideo.linkGroupId);
});

test("a fade never survives on an edge that a cut created", () => {
  const faded = () =>
    createTimeline({
      tracks: [
        createTrack({
          type: "video",
          clips: [createClip({ id: "shot", mediaRef: "shot", startFrame: 0, durationFrames: 100, fadeInFrames: 10, fadeOutFrames: 10 })]
        })
      ]
    });

  const tail = faded();
  rippleDeleteLinkedRanges(tail, 0, [{ start: 80, end: 100 }]);
  assert.deepEqual([tail.tracks[0].clips[0].fadeInFrames, tail.tracks[0].clips[0].fadeOutFrames], [10, 0]);

  const head = faded();
  rippleDeleteLinkedRanges(head, 0, [{ start: 0, end: 20 }]);
  assert.deepEqual([head.tracks[0].clips[0].fadeInFrames, head.tracks[0].clips[0].fadeOutFrames], [0, 10]);

  // An overwrite that trims the end used to keep the fade-out, unlike every other cut.
  const overwritten = faded();
  clearRegion(overwritten.tracks[0], 80, 120);
  assert.deepEqual([overwritten.tracks[0].clips[0].fadeInFrames, overwritten.tracks[0].clips[0].fadeOutFrames], [10, 0]);
});

test("a transform given by its top-left corner is centred on the middle of its box", () => {
  const transform = createTransform({ x: 0.1, y: 0.2, width: 0.5, height: 0.4 });
  assert.ok(Math.abs(transform.centerX - 0.35) < 1e-9, `centerX ${transform.centerX}`);
  assert.ok(Math.abs(transform.centerY - 0.4) < 1e-9, `centerY ${transform.centerY}`);
});
