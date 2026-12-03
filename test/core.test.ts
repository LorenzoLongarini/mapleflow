import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { projectConstants } from "../src/core/constants.js";
import {
  getProjectPackageRecoveryInfo,
  isMapleFlowPackage,
  readProjectPackage,
  restoreProjectPackageRecovery,
  writeProjectPackage
} from "../src/core/projectPackage.js";
import {
  clipEndFrame,
  computeOverwrite,
  computeRippleShiftsForRanges,
  fadeMultiplier,
  sampleNumberTrack,
  timelineTotalFrames,
  transformAt
} from "../src/core/timeline.js";
import { createClip, createMediaManifest, createTimeline, createTrack } from "../src/core/types.js";

test("timeline defaults match MapleFlow package defaults", () => {
  const timeline = createTimeline({
    tracks: [
      createTrack({
        type: "video",
        clips: [
          createClip({
            id: "clip-1",
            mediaRef: "media-1",
            startFrame: 12,
            durationFrames: 48
          })
        ]
      })
    ]
  });

  assert.equal(timeline.fps, 30);
  assert.equal(timeline.width, 1920);
  assert.equal(timeline.height, 1080);
  assert.equal(timeline.backgroundColor, "#000000");
  assert.equal(timeline.tracks[0].syncLocked, true);
  assert.equal(timelineTotalFrames(timeline), 60);
  assert.deepEqual(timeline.tracks[0].clips[0].initialTransform, timeline.tracks[0].clips[0].transform);
  assert.equal(timeline.tracks[0].clips[0].initialOpacity, 1);
});

test("keyframes and transforms follow Swift timeline semantics", () => {
  const clip = createClip({
    mediaRef: "media-1",
    startFrame: 100,
    durationFrames: 100,
    transform: { centerX: 0.5, centerY: 0.5, width: 1, height: 1 },
    positionTrack: {
      keyframes: [
        { frame: 0, value: { a: 0, b: 0 }, interpolationOut: "linear" },
        { frame: 100, value: { a: 0.5, b: 0.25 }, interpolationOut: "linear" }
      ]
    },
    scaleTrack: {
      keyframes: [
        { frame: 0, value: { a: 1, b: 1 }, interpolationOut: "linear" },
        { frame: 100, value: { a: 0.5, b: 0.5 }, interpolationOut: "linear" }
      ]
    }
  });

  const transform = transformAt(clip, 150);

  assert.deepEqual(transform, {
    centerX: 0.625,
    centerY: 0.5,
    width: 0.75,
    height: 0.75,
    rotation: 0,
    flipHorizontal: false,
    flipVertical: false
  });
});

test("fade and keyframe interpolation matches MapleFlow math", () => {
  const clip = createClip({
    mediaRef: "media-1",
    startFrame: 0,
    durationFrames: 100,
    fadeInFrames: 20,
    fadeOutFrames: 20,
    fadeInInterpolation: "smooth",
    fadeOutInterpolation: "linear"
  });

  assert.equal(fadeMultiplier(clip, 0), 0);
  assert.equal(fadeMultiplier(clip, 20), 1);
  assert.equal(fadeMultiplier(clip, 90), 0.5);

  assert.equal(
    sampleNumberTrack(
      {
        keyframes: [
          { frame: 0, value: 0, interpolationOut: "hold" },
          { frame: 10, value: 1, interpolationOut: "linear" }
        ]
      },
      5,
      9
    ),
    0
  );
});

test("overwrite and ripple engines match pure Swift engine behavior", () => {
  const clip = createClip({
    id: "clip",
    mediaRef: "media-1",
    startFrame: 10,
    durationFrames: 100,
    trimStartFrame: 5,
    speed: 2
  });

  const actions = computeOverwrite([clip], 40, 60);

  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, "split");
  if (actions[0].type === "split") {
    assert.equal(actions[0].leftDuration, 30);
    assert.equal(actions[0].rightStartFrame, 60);
    assert.equal(actions[0].rightTrimStart, 105);
    assert.equal(actions[0].rightDuration, 50);
  }

  const shifts = computeRippleShiftsForRanges(
    [
      createClip({ id: "a", mediaRef: "a", startFrame: 0, durationFrames: 10 }),
      createClip({ id: "b", mediaRef: "b", startFrame: 20, durationFrames: 10 }),
      createClip({ id: "c", mediaRef: "c", startFrame: 40, durationFrames: 10 })
    ],
    [
      { start: 10, end: 20 },
      { start: 30, end: 40 }
    ]
  );

  assert.deepEqual(shifts, [
    { clipId: "b", newStartFrame: 10 },
    { clipId: "c", newStartFrame: 20 }
  ]);
});

test("project package IO preserves media and thumbnail on save-as", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-"));
  const source = path.join(root, "Source.mapleflow");
  const destination = path.join(root, "Destination.mapleflow");
  try {
    await fs.mkdir(path.join(source, projectConstants.mediaDirectoryName), { recursive: true });
    await fs.writeFile(path.join(source, projectConstants.mediaDirectoryName, "clip.mp4"), "MEDIA");
    await fs.writeFile(path.join(source, projectConstants.thumbnailFilename), "THUMB");

    const timeline = createTimeline({
      tracks: [
        createTrack({
          id: "track-1",
          type: "video",
          clips: [createClip({ id: "clip-1", mediaRef: "asset-1", startFrame: 0, durationFrames: 30 })]
        })
      ]
    });
    const manifest = createMediaManifest({
      entries: [
        {
          id: "asset-1",
          name: "Clip",
          type: "video",
          source: { project: { relativePath: "media/clip.mp4" } },
          duration: 1
        }
      ]
    });

    await writeProjectPackage({ timeline, manifest }, destination, source);
    const loaded = await readProjectPackage(destination);
    const rawProject = JSON.parse(await fs.readFile(path.join(destination, projectConstants.timelineFilename), "utf8"));

    assert.equal(isMapleFlowPackage(destination), true);
    assert.equal(isMapleFlowPackage(path.join(root, "Other.zip")), false);
    assert.equal("displayHeight" in rawProject.tracks[0], false);
    assert.equal(clipEndFrame(loaded.timeline.tracks[0].clips[0]), 30);
    const sourceRef = loaded.manifest?.entries[0].source;
    assert.ok(sourceRef && "project" in sourceRef);
    assert.equal(sourceRef.project.relativePath, "media/clip.mp4");
    assert.equal(await fs.readFile(path.join(destination, projectConstants.mediaDirectoryName, "clip.mp4"), "utf8"), "MEDIA");
    assert.equal(await fs.readFile(path.join(destination, projectConstants.thumbnailFilename), "utf8"), "THUMB");
  } finally {
    if (path.resolve(root).startsWith(path.resolve(os.tmpdir()))) {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("project package writes recoverable in-place snapshots", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-recovery-"));
  const projectPath = path.join(root, "Recoverable.mapleflow");
  try {
    const firstTimeline = createTimeline({
      tracks: [
        createTrack({
          id: "track-1",
          type: "video",
          clips: [createClip({ id: "clip-1", mediaRef: "asset-1", startFrame: 0, durationFrames: 30 })]
        })
      ]
    });
    const secondTimeline = createTimeline({
      tracks: [
        createTrack({
          id: "track-1",
          type: "video",
          clips: [createClip({ id: "clip-1", mediaRef: "asset-1", startFrame: 0, durationFrames: 60 })]
        })
      ]
    });
    const manifest = createMediaManifest({
      entries: [{ id: "asset-1", name: "Clip", type: "video", source: { external: { absolutePath: "C:/clip.mp4" } }, duration: 2 }]
    });

    await writeProjectPackage({ timeline: firstTimeline, manifest }, projectPath);
    assert.equal((await getProjectPackageRecoveryInfo(projectPath)).available, false);

    await writeProjectPackage({ timeline: secondTimeline, manifest }, projectPath, projectPath);
    const recovery = await getProjectPackageRecoveryInfo(projectPath);
    assert.equal(recovery.available, true);
    assert.equal(recovery.files.includes(projectConstants.timelineFilename), true);
    assert.equal((await readProjectPackage(projectPath)).timeline.tracks[0].clips[0].durationFrames, 60);

    await restoreProjectPackageRecovery(projectPath);
    assert.equal((await readProjectPackage(projectPath)).timeline.tracks[0].clips[0].durationFrames, 30);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
