import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import test from "node:test";
import { EditorSession } from "../src/app/editorSession.js";
import { ProjectStore } from "../src/app/projectStore.js";
import { projectConstants } from "../src/core/constants.js";
import { opacityAt } from "../src/core/timeline.js";
import { createMediaManifest } from "../src/core/types.js";
import { startMapleFlowMcpHttpServer } from "../src/mcp/http.js";
import { ffmpegBinary, ffprobeBinary } from "../src/media/binaries.js";

const execFileAsync = promisify(execFile);

test("editor session adds linked video/audio clips and can undo", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        {
          id: "asset-video",
          name: "Shot",
          type: "video",
          source: { external: { absolutePath: "C:/media/shot.mp4" } },
          duration: 2,
          hasAudio: true
        }
      ]
    })
  );
  const session = new EditorSession(store);

  const result = await session.addClips({
    entries: [{ mediaRef: "asset-video", startFrame: 10, durationFrames: 30 }]
  });

  assert.equal(Array.isArray(result.addedClipIds), true);
  assert.equal(store.timeline.tracks.length, 2);
  assert.equal(store.timeline.tracks.some((track) => track.type === "audio"), true);
  assert.equal(store.timeline.tracks.flatMap((track) => track.clips).length, 2);

  await session.undo();

  assert.equal(store.timeline.tracks.length, 0);
});

test("moving a unified video is not blocked by a hidden linked-audio lane", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        {
          id: "movable-video",
          name: "Movable video",
          type: "video",
          source: { external: { absolutePath: "C:/media/movable.mp4" } },
          duration: 2,
          hasAudio: true
        },
        {
          id: "stationary-audio",
          name: "Stationary audio",
          type: "audio",
          source: { external: { absolutePath: "C:/media/stationary.wav" } },
          duration: 1
        }
      ]
    })
  );
  const session = new EditorSession(store);
  const added = await session.addClips({
    entries: [{ mediaRef: "movable-video", startFrame: 0, durationFrames: 30 }]
  });
  const videoId = (added.addedClipIds as string[]).find((clipId) =>
    store.timeline.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.mediaType === "video"
  )!;
  const originalAudioTrackIndex = store.timeline.tracks.findIndex((track) => track.type === "audio");
  await session.addClips({
    entries: [{ mediaRef: "stationary-audio", trackIndex: originalAudioTrackIndex, startFrame: 60, durationFrames: 30 }]
  });

  await session.moveClips({ moves: [{ clipId: videoId, toFrame: 60 }] });

  const video = store.timeline.tracks.flatMap((track) => track.clips).find((clip) => clip.id === videoId)!;
  const linkedAudio = store.timeline.tracks.flatMap((track) => track.clips).find((clip) =>
    clip.mediaType === "audio" && clip.linkGroupId === video.linkGroupId
  )!;
  const linkedAudioTrackIndex = store.timeline.tracks.findIndex((track) => track.clips.some((clip) => clip.id === linkedAudio.id));
  assert.equal(video.startFrame, 60);
  assert.equal(linkedAudio.startFrame, 60);
  assert.notEqual(linkedAudioTrackIndex, originalAudioTrackIndex, "the invisible companion may move to another audio lane instead of blocking the visible video");
  assert.equal(store.timeline.tracks[originalAudioTrackIndex].clips.some((clip) => clip.mediaRef === "stationary-audio"), true);
});

test("removing a unified video lane also removes its linked source audio", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [{
        id: "unified-av",
        name: "Unified AV",
        type: "video",
        source: { external: { absolutePath: "C:/media/unified.mp4" } },
        duration: 1,
        hasAudio: true
      }]
    })
  );
  const session = new EditorSession(store);
  await session.addClips({ entries: [{ mediaRef: "unified-av", startFrame: 0, durationFrames: 30 }] });

  const videoTrackIndex = store.timeline.tracks.findIndex((track) => track.type === "video");
  const removed = await session.removeTracks({ trackIndexes: [videoTrackIndex] });

  assert.equal((removed.removedClipIds as string[]).length, 2);
  assert.equal(store.timeline.tracks.flatMap((track) => track.clips).length, 0);
});

test("splitting linked video and audio keeps the two temporal halves independent", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [{
        id: "linked-source",
        name: "Linked source",
        type: "video",
        source: { external: { absolutePath: "C:/media/linked.mp4" } },
        duration: 2,
        hasAudio: true
      }]
    })
  );
  const session = new EditorSession(store);
  const added = await session.addClips({
    entries: [{ mediaRef: "linked-source", startFrame: 0, durationFrames: 60 }]
  });
  const videoId = (added.addedClipIds as string[])[0];
  await session.setClipProperties({ clipIds: [videoId], fadeInFrames: 6, fadeOutFrames: 8 });
  await session.setKeyframes({
    clipId: videoId,
    property: "opacity",
    keyframes: [[0, 0, "linear"], [60, 1, "linear"]]
  });

  const split = await session.splitClips({ splits: [{ clipId: videoId, atFrame: 30 }] });
  assert.equal((split.createdClipIds as string[]).length, 2, "cutting video also cuts its linked audio");

  const clipsAfterSplit = store.timeline.tracks.flatMap((track) => track.clips);
  assert.equal(clipsAfterSplit.length, 4);
  const leftGroups = new Set(clipsAfterSplit.filter((clip) => clip.startFrame === 0).map((clip) => clip.linkGroupId));
  const rightGroups = new Set(clipsAfterSplit.filter((clip) => clip.startFrame === 30).map((clip) => clip.linkGroupId));
  assert.equal(leftGroups.size, 1);
  assert.equal(rightGroups.size, 1);
  assert.notEqual([...leftGroups][0], [...rightGroups][0]);
  const leftVideo = clipsAfterSplit.find((clip) => clip.id === videoId)!;
  const rightVideo = clipsAfterSplit.find((clip) => clip.mediaType === "video" && clip.startFrame === 30)!;
  assert.equal(leftVideo.fadeOutFrames, 0, "the cut edge must not inherit the original fade-out");
  assert.equal(rightVideo.fadeInFrames, 0, "the cut edge must not inherit the original fade-in");
  assert.equal(rightVideo.fadeOutFrames, 8);
  assert.ok(Math.abs(opacityAt(rightVideo, 30) - 0.5) < 0.0001, "animation must remain continuous at the cut");

  await session.removeClips({ clipIds: [videoId] });
  const remaining = store.timeline.tracks.flatMap((track) => track.clips);
  assert.equal(remaining.length, 2, "removing the left half must not remove the right half");
  assert.equal(remaining.every((clip) => clip.startFrame === 30 && clip.durationFrames === 30), true);
});

test("editor session never truncates an occupied layer unless overwrite is explicit", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        {
          id: "first-still",
          name: "First still",
          type: "image",
          source: { external: { absolutePath: "C:/media/first.png" } },
          duration: 4
        },
        {
          id: "second-still",
          name: "Second still",
          type: "image",
          source: { external: { absolutePath: "C:/media/second.png" } },
          duration: 4
        }
      ]
    })
  );
  const session = new EditorSession(store);
  const first = await session.addClips({
    entries: [{ mediaRef: "first-still", startFrame: 0, durationFrames: 60 }]
  });
  const firstId = (first.addedClipIds as string[])[0];

  await assert.rejects(
    session.addClips({
      entries: [{ mediaRef: "second-still", trackIndex: 0, startFrame: 20, durationFrames: 30 }]
    }),
    /overlaps an existing clip/
  );

  assert.deepEqual(store.timeline.tracks[0].clips.map((clip) => [clip.id, clip.startFrame, clip.durationFrames]), [
    [firstId, 0, 60]
  ]);
});

test("editor session inserts a video before or after the playhead without overwriting clips", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        { id: "first", name: "First", type: "video", source: { external: { absolutePath: "C:/media/first.mp4" } }, duration: 2 },
        { id: "inserted", name: "Inserted", type: "video", source: { external: { absolutePath: "C:/media/inserted.mp4" } }, duration: 1 }
      ]
    })
  );
  const session = new EditorSession(store);
  await session.addClips({ entries: [{ mediaRef: "first", startFrame: 0, durationFrames: 60 }] });

  await session.insertClips({
    trackIndex: 0,
    atFrame: 0,
    entries: [{ mediaRef: "inserted", durationFrames: 30 }]
  });
  await session.insertClips({
    trackIndex: 0,
    atFrame: 90,
    entries: [{ mediaRef: "inserted", durationFrames: 30 }]
  });

  assert.deepEqual(
    store.timeline.tracks[0].clips
      .sort((a, b) => a.startFrame - b.startFrame)
      .map((clip) => [clip.mediaRef, clip.startFrame, clip.durationFrames]),
    [["inserted", 0, 30], ["first", 30, 60], ["inserted", 90, 30]]
  );
});

test("inserting a silent WebM keeps linked source audio aligned with the original video", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        { id: "source", name: "Source", type: "video", source: { external: { absolutePath: "C:/media/source.mp4" } }, duration: 2, hasAudio: true },
        { id: "overlay", name: "Silent WebM", type: "video", source: { external: { absolutePath: "C:/media/overlay.webm" } }, duration: 1, hasAudio: false }
      ]
    })
  );
  const session = new EditorSession(store);
  await session.addClips({ entries: [{ mediaRef: "source", startFrame: 0, durationFrames: 60 }] });
  await session.insertClips({ trackIndex: 0, atFrame: 0, entries: [{ mediaRef: "overlay", durationFrames: 30 }] });

  const visual = store.timeline.tracks[0].clips.sort((a, b) => a.startFrame - b.startFrame);
  const audio = store.timeline.tracks.find((track) => track.type === "audio")?.clips ?? [];
  assert.deepEqual(visual.map((clip) => [clip.mediaRef, clip.startFrame]), [["overlay", 0], ["source", 30]]);
  assert.deepEqual(audio.map((clip) => [clip.mediaRef, clip.startFrame]), [["source", 30]]);
});

test("editor session can create a video-only lower duplicate for background blur", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        {
          id: "asset-video",
          name: "Shot",
          type: "video",
          source: { external: { absolutePath: "C:/media/shot.mp4" } },
          duration: 2,
          hasAudio: true
        }
      ]
    })
  );
  const session = new EditorSession(store);

  await session.addClips({
    entries: [{ mediaRef: "asset-video", startFrame: 0, durationFrames: 30 }]
  });
  await session.addTracks({ entries: [{ type: "video", index: 1 }] });
  const duplicate = await session.addClips({
    entries: [{
      mediaRef: "asset-video",
      trackIndex: 1,
      startFrame: 0,
      durationFrames: 30,
      includeLinkedAudio: false,
      transform: { centerX: 0.5, centerY: 0.5, width: 1.4, height: 1, rotation: 0 }
    }]
  });
  const duplicateId = (duplicate.addedClipIds as string[])[0];
  await session.applyEffect({ clipIds: [duplicateId], type: "blur", params: { radius: 18 } });

  assert.deepEqual(store.timeline.tracks.map((track) => track.type), ["video", "video", "audio"]);
  assert.equal(store.timeline.tracks[1].clips.length, 1);
  assert.equal(store.timeline.tracks[1].clips[0].transform.width, 1.4);
  assert.equal(store.timeline.tracks[1].clips[0].effects?.[0].type, "blur");
  assert.equal(store.timeline.tracks[2].clips.length, 1);
});

test("editor session persists layer order and canvas background", async () => {
  const store = await ProjectStore.open();
  const session = new EditorSession(store);
  await session.addTracks({ entries: [{ type: "video" }, { type: "video" }, { type: "video" }] });
  const originalIds = store.timeline.tracks.map((track) => track.id);

  const moved = await session.moveTracks({ fromTrack: 2, toTrack: 0 });
  assert.equal(moved.trackId, originalIds[2]);
  assert.deepEqual(store.timeline.tracks.map((track) => track.id), [originalIds[2], originalIds[0], originalIds[1]]);

  await session.setProjectSettings({ backgroundColor: "#316a9b" });
  assert.equal(store.timeline.backgroundColor, "#316a9b");
  await assert.rejects(() => session.setProjectSettings({ backgroundColor: "blue" }), /backgroundColor/);
});

test("editor session groups cut pieces and moves groups or multi-selections together", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        {
          id: "group-source",
          name: "Grouped source",
          type: "video",
          source: { external: { absolutePath: "C:/media/grouped.mp4" } },
          duration: 10,
          hasAudio: false
        },
        {
          id: "flash-overlay",
          name: "Flash",
          type: "image",
          source: { external: { absolutePath: "C:/media/flash.png" } },
          duration: 1
        }
      ]
    })
  );
  const session = new EditorSession(store);
  await session.addTracks({ entries: [{ type: "video" }, { type: "video" }] });
  const added = await session.addClips({
    entries: [
      { mediaRef: "group-source", trackIndex: 0, startFrame: 0, durationFrames: 10, includeLinkedAudio: false },
      { mediaRef: "group-source", trackIndex: 0, startFrame: 10, durationFrames: 10, includeLinkedAudio: false },
      { mediaRef: "group-source", trackIndex: 0, startFrame: 100, durationFrames: 10, includeLinkedAudio: false }
    ]
  });
  const [firstId, secondId, thirdId] = added.addedClipIds as string[];
  const overlay = await session.addClips({
    entries: [{
      mediaRef: "flash-overlay",
      trackIndex: 1,
      startFrame: 5,
      durationFrames: 10,
      includeLinkedAudio: false,
      generatedRole: "transition-overlay",
      sourceClipId: secondId
    }]
  });
  const overlayId = (overlay.addedClipIds as string[])[0];

  const grouped = await session.groupClips({ clipIds: [firstId, secondId, thirdId] });
  assert.equal(typeof grouped.editGroupId, "string");
  assert.equal((grouped.clipIds as string[]).length, 4, "three selected clips plus their transition overlay belong to the group");
  const groupedClips = store.timeline.tracks[0].clips.filter((clip) => [firstId, secondId, thirdId].includes(clip.id));
  assert.equal(new Set(groupedClips.map((clip) => clip.editGroupId)).size, 1);
  assert.equal(groupedClips[0].editGroupId, grouped.editGroupId);
  assert.equal(store.timeline.tracks[1].clips.find((clip) => clip.id === overlayId)?.editGroupId, grouped.editGroupId);
  assert.equal((session.getTimeline() as any).tracks[0].clips.find((clip: any) => clip.id === firstId).editGroupId, grouped.editGroupId);

  const movedGroup = await session.moveClips({ moves: [{ clipId: firstId, toFrame: 20 }] });
  assert.deepEqual(
    (movedGroup.moves as Array<{ clipId: string; startFrame: number }>)
      .filter((move) => [firstId, secondId, thirdId].includes(move.clipId))
      .sort((a, b) => a.startFrame - b.startFrame)
      .map((move) => move.startFrame),
    [20, 30, 120]
  );
  assert.equal(store.timeline.tracks[1].clips.find((clip) => clip.id === overlayId)?.startFrame, 25);

  await session.ungroupClips({ clipIds: [firstId] });
  assert.equal(store.timeline.tracks[0].clips.filter((clip) => [firstId, secondId, thirdId].includes(clip.id)).every((clip) => !clip.editGroupId), true);
  assert.equal(store.timeline.tracks[1].clips.find((clip) => clip.id === overlayId)?.editGroupId, undefined);

  await session.moveClips({
    moves: [
      { clipId: firstId, toFrame: 40 },
      { clipId: secondId, toFrame: 50 },
      { clipId: thirdId, toFrame: 110 }
    ]
  });
  assert.deepEqual(
    store.timeline.tracks[0].clips.map((clip) => clip.startFrame).sort((a, b) => a - b),
    [40, 50, 110]
  );
});

test("editor session mutates clips, keyframes, text, and folders", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        {
          id: "asset-image",
          name: "Still",
          type: "image",
          source: { external: { absolutePath: "C:/media/still.png" } },
          duration: 5
        }
      ]
    })
  );
  const session = new EditorSession(store);

  const add = await session.addClips({
    entries: [{ mediaRef: "asset-image", startFrame: 0, durationFrames: 60 }]
  });
  const clipId = (add.addedClipIds as string[])[0];

  await session.setClipProperties({
    clipIds: [clipId],
    opacity: 0.5,
    volume: 1.5,
    transform: { centerX: 0.25, centerY: 0.75, width: 0.5, height: 0.5 },
    crop: { left: 0.1, top: 0.2, right: 0.05, bottom: 0.15 }
  });
  await session.setKeyframes({
    clipId,
    property: "opacity",
    keyframes: [
      [0, 0, "linear"],
      [30, 1]
    ]
  });
  await session.applyColor({ clipIds: [clipId], brightness: 0.1, contrast: 1.2 });
  await session.applyEffect({ clipIds: [clipId], type: "blur", params: { radius: 4 } });
  await session.addTexts({
    entries: [{ startFrame: 5, durationFrames: 20, content: "TITLE", color: "#ff0000" }]
  });
  const folder = await session.createFolder({ name: "References" });
  await session.moveToFolder({ assetIds: ["asset-image"], folderId: folder.id });
  const search = session.searchMedia({ query: "Still" });
  const inspectedTimeline = session.inspectTimeline({ startFrame: 10 });
  const color = session.inspectColor({ clipId });

  const updatedClip = store.timeline.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
  assert.equal(updatedClip?.opacity, 0.5);
  assert.equal(updatedClip?.volume, 1.5);
  assert.deepEqual(updatedClip?.crop, { left: 0.1, top: 0.2, right: 0.05, bottom: 0.15 });
  assert.equal(updatedClip?.opacityTrack?.keyframes.length, 2);
  assert.equal(updatedClip?.effects?.length, 2);
  assert.equal(store.timeline.tracks.flatMap((track) => track.clips).some((clip) => clip.mediaType === "text"), true);
  assert.equal(store.manifest.entries[0].folderId, folder.id);
  assert.equal((search.visual as unknown[]).length, 1);
  assert.equal((inspectedTimeline.frames as Array<{ visibleClips: unknown[] }>)[0].visibleClips.length >= 1, true);
  assert.equal((color.effects as unknown[]).length, 1);

  await session.applyEffect({ clipIds: [clipId], type: "blur", params: { radius: 6 } });
  const replacedBlur = store.timeline.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.effects
    ?.find((effect) => effect.type === "blur");
  assert.equal(replacedBlur?.params.radius.value, 6);
  assert.equal(store.timeline.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.effects?.length, 2);
  await session.removeEffect({ clipIds: [clipId], type: "blur" });
  assert.equal(store.timeline.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.effects?.some((effect) => effect.type === "blur"), false);
});

test("editor session places transcript segments as grouped caption clips", async () => {
  const store = await ProjectStore.open();
  const session = new EditorSession(store);

  const result = await session.addCaptions({
    captionGroupId: "captions-main",
    segments: [
      { start: 0, end: 1.25, text: "First line" },
      { start: 1.25, end: 2.5, text: "Second line" }
    ],
    fontSize: 44,
    color: "#ffffff"
  });

  assert.equal((result.addedClipIds as string[]).length, 2);
  assert.equal(result.captionGroupId, "captions-main");
  assert.equal(typeof result.mediaRef, "string");
  assert.equal(store.timeline.tracks[0].type, "text");
  assert.equal(store.timeline.tracks[0].clips.every((clip) => clip.captionGroupId === "captions-main"), true);
  assert.equal(store.timeline.tracks[0].clips.every((clip) => clip.mediaRef === result.mediaRef), true);
  const subtitleMedia = store.manifest.entries.find((entry) => entry.id === result.mediaRef);
  assert.equal(subtitleMedia?.type, "text");
  assert.equal(subtitleMedia?.transcriptSegments?.length, 2);
  assert.deepEqual(
    store.timeline.tracks[0].clips.map((clip) => [clip.startFrame, clip.durationFrames, clip.textContent]),
    [
      [0, 38, "First line"],
      [38, 37, "Second line"]
    ]
  );

  const compact = session.getTimeline() as {
    tracks: Array<{ clips: unknown[] }>;
    captionGroups?: Array<{ groupId: string; clipCount: number }>;
  };
  assert.equal(compact.captionGroups?.[0]?.groupId, "captions-main");
  assert.equal(compact.captionGroups?.[0]?.clipCount, 2);
  assert.equal(compact.tracks[0].clips.length, 0, "compact MCP reads keep caption groups collapsed");
  const expanded = session.getTimeline({ expandCaptions: true }) as { tracks: Array<{ clips: Array<{ id: string }> }> };
  assert.deepEqual(expanded.tracks[0].clips.map((clip) => clip.id), result.addedClipIds);

  await session.addCaptions({
    entries: [{ startFrame: 90, durationFrames: 30, content: "Reused caption" }],
    trackIndex: 0,
    mediaRef: result.mediaRef,
    preserveMedia: true
  });
  const preservedMedia = store.manifest.entries.find((entry) => entry.id === result.mediaRef);
  assert.equal(preservedMedia?.transcriptSegments?.length, 2);
  assert.equal(store.timeline.tracks[0].clips.at(-1)?.textContent, "Reused caption");
});

test("editor session exports a standalone .mapleflow package", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-export-"));
  const destination = path.join(root, "Exported.mapleflow");
  try {
    const store = await ProjectStore.open();
    const session = new EditorSession(store);
    await session.exportProject({ mode: "mapleflow", outputPath: destination });

    assert.equal(await exists(path.join(destination, projectConstants.timelineFilename)), true);
    assert.equal(await exists(path.join(destination, projectConstants.manifestFilename)), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("editor session exports XML and FCPXML timeline interchange files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-xml-"));
  const xmlPath = path.join(root, "Timeline.xml");
  const fcpxmlPath = path.join(root, "Timeline.fcpxml");
  try {
    const store = await ProjectStore.open();
    store.replaceManifest(
      createMediaManifest({
        entries: [
          {
            id: "asset-video",
            name: "Shot & Cut",
            type: "video",
            source: { external: { absolutePath: "C:/media/shot.mp4" } },
            duration: 2
          }
        ]
      })
    );
    const session = new EditorSession(store);
    await session.addClips({ entries: [{ mediaRef: "asset-video", startFrame: 0, durationFrames: 30 }] });

    await session.exportProject({ mode: "xml", outputPath: xmlPath });
    await session.exportProject({ mode: "fcpxml", outputPath: fcpxmlPath });

    assert.match(await fs.readFile(xmlPath, "utf8"), /<xmeml version="5">/);
    assert.match(await fs.readFile(fcpxmlPath, "utf8"), /<fcpxml version="1.10">/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("editor session inspects media previews and exports video with FFmpeg", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ffmpeg-"));
  const imagePath = path.join(root, "still.png");
  const videoPath = path.join(root, "render.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=64x64:d=1",
      "-frames:v",
      "1",
      imagePath
    ]);

    const store = await ProjectStore.open();
    const session = new EditorSession(store);
    await session.importMedia({ source: { path: imagePath }, name: "Generated Still" });
    const mediaRef = store.manifest.entries[0].id;

    const inspected = await session.inspectMedia({ mediaRef, maxFrames: 1 });
    assert.equal((inspected.visual as Array<{ base64?: string }>).length, 1);
    assert.equal(typeof (inspected.visual as Array<{ base64?: string }>)[0].base64, "string");

    const added = await session.addClips({ entries: [{ mediaRef, startFrame: 0, durationFrames: 15 }] });
    const clipId = (added.addedClipIds as string[])[0];
    const preview = await session.renderPreviewFrame({ frame: 0 });
    assert.equal(typeof ((preview.image as { base64?: string }).base64), "string");
    const cachedPreview = await session.renderPreviewFrame({ frame: 0 });
    assert.equal(cachedPreview.cached, true);

    await session.setClipProperties({ clipIds: [clipId], fadeInFrames: 3, fadeOutFrames: 3 });
    await session.setKeyframes({
      clipId,
      property: "opacity",
      keyframes: [[0, 0.2, "linear"], [15, 0.8, "linear"]]
    });
    const beforeCut = await session.renderPreviewFrame({ frame: 7 });
    await session.splitClips({ splits: [{ clipId, atFrame: 7 }] });
    const afterCut = await session.renderPreviewFrame({ frame: 7 });
    assert.equal(
      (afterCut.image as { base64?: string }).base64,
      (beforeCut.image as { base64?: string }).base64,
      "a cut must not introduce a black or altered boundary frame"
    );

    await session.addTexts({ entries: [{ startFrame: 0, durationFrames: 15, content: "Windows" }] });
    const exported = await session.exportProject({ mode: "video", outputPath: videoPath });
    assert.equal(exported.status, "finished");
    assert.equal(await exists(videoPath), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("editor session exports composited text over visual layers", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-text-export-"));
  const imagePath = path.join(root, "black.png");
  const videoPath = path.join(root, "text-render.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=160x90:d=1",
      "-frames:v",
      "1",
      imagePath
    ]);

    const store = await ProjectStore.open();
    const session = new EditorSession(store);
    await session.setProjectSettings({ fps: 30, width: 160, height: 90 });
    await session.importMedia({ source: { path: imagePath }, name: "Black Still" });
    const mediaRef = store.manifest.entries[0].id;
    const add = await session.addClips({ entries: [{ mediaRef, startFrame: 0, durationFrames: 30 }] });
    await session.applyColor({ clipIds: add.addedClipIds as string[], brightness: 0.05, contrast: 1.1 });
    await session.applyEffect({ clipIds: add.addedClipIds as string[], type: "blur", params: { radius: 1 } });
    await session.addTexts({
      entries: [{ startFrame: 0, durationFrames: 30, content: "TEXT", fontSize: 72, color: "#ffffff" }]
    });

    const exported = await session.exportProject({ mode: "video", outputPath: videoPath });
    assert.equal(exported.status, "finished");
    assert.equal(await exists(videoPath), true);
    assert.equal((await averageFrameRgb(videoPath)) > 2, true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("editor session exports linked source audio in video renders", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-audio-export-"));
  const sourcePath = path.join(root, "source-with-audio.mp4");
  const videoPath = path.join(root, "audio-render.mp4");
  const mutedVideoPath = path.join(root, "muted-audio-render.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=96x64:rate=30:duration=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      sourcePath
    ]);

    const store = await ProjectStore.open();
    const session = new EditorSession(store);
    await session.importMedia({ source: { path: sourcePath }, name: "AV Source" });
    const mediaRef = store.manifest.entries[0].id;
    assert.equal(store.manifest.entries[0].hasAudio, true);
    await session.addClips({ entries: [{ mediaRef, startFrame: 0, durationFrames: 30 }] });

    const exported = await session.exportProject({ mode: "video", outputPath: videoPath });
    assert.equal(exported.status, "finished");
    assert.equal(await exportedVideoHasAudio(videoPath), true);

    const videoTrackIndex = store.timeline.tracks.findIndex((track) => track.type === "video");
    await session.setTrackProperties({ trackIndex: videoTrackIndex, muted: true });
    const mutedExport = await session.exportProject({ mode: "video", outputPath: mutedVideoPath });
    assert.equal(mutedExport.status, "finished");
    assert.equal(await exportedVideoHasAudio(mutedVideoPath), false, "muting the unified video lane must also mute linked source audio");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("editor session reports offline media and can relink it", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-relink-"));
  const firstPath = path.join(root, "first.png");
  const secondPath = path.join(root, "second.png");
  try {
    await execFileAsync(ffmpegBinary(), ["-y", "-f", "lavfi", "-i", "color=c=red:s=32x32:d=1", "-frames:v", "1", firstPath]);
    await execFileAsync(ffmpegBinary(), ["-y", "-f", "lavfi", "-i", "color=c=green:s=32x32:d=1", "-frames:v", "1", secondPath]);

    const store = await ProjectStore.open();
    const session = new EditorSession(store);
    const imported = await session.importMedia({ source: { path: firstPath }, name: "Relink Me" });
    const mediaRef = imported.mediaRef as string;
    await fs.rm(firstPath);

    const offline = session.getMedia() as { entries: Array<{ id: string; status: string }> };
    assert.equal(offline.entries.find((entry) => entry.id === mediaRef)?.status, "offline");

    const relinked = await session.relinkMedia({ mediaRef, path: secondPath });
    assert.equal(relinked.status, "online");
    const online = session.getMedia() as { entries: Array<{ id: string; status: string; resolvedPath: string }> };
    assert.equal(online.entries.find((entry) => entry.id === mediaRef)?.status, "online");
    assert.equal(online.entries.find((entry) => entry.id === mediaRef)?.resolvedPath, secondPath);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("project store can create a new .mapleflow package", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-create-"));
  const projectPath = path.join(root, "NewProject.mapleflow");
  try {
    const store = await ProjectStore.open(projectPath, { createIfMissing: true });

    assert.equal(store.timeline.fps, 30);
    assert.equal(await exists(path.join(projectPath, projectConstants.timelineFilename)), true);
    assert.equal(await exists(path.join(projectPath, projectConstants.manifestFilename)), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("MCP add_clips mutates the shared Windows editor session", async () => {
  const store = await ProjectStore.open();
  store.replaceManifest(
    createMediaManifest({
      entries: [
        {
          id: "asset-audio",
          name: "VO",
          type: "audio",
          source: { external: { absolutePath: "C:/media/vo.wav" } },
          duration: 4
        }
      ]
    })
  );
  const server = await startMapleFlowMcpHttpServer({ port: 0, store });
  const client = new Client({ name: "mapleflow-windows-edit-test", version: "0.1.0" });

  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    await client.callTool({
      name: "add_clips",
      arguments: { entries: [{ mediaRef: "asset-audio", startFrame: 0, durationFrames: 30 }] }
    });
    const timelineResult = (await client.callTool({ name: "get_timeline", arguments: {} })) as {
      content: Array<{ type: string; text?: string }>;
    };
    const timeline = JSON.parse(timelineResult.content[0].text ?? "{}");
    assert.equal(timeline.tracks.length, 1);
    assert.equal(timeline.tracks[0].clips.length, 1);
    assert.equal(timeline.tracks[0].clips[0][1], "asset-audio");
  } finally {
    await client.close();
    await server.close();
  }
});

async function averageFrameRgb(videoPath: string): Promise<number> {
  const result = await execFileAsync(ffmpegBinary(), [
    "-v",
    "error",
    "-i",
    videoPath,
    "-frames:v",
    "1",
    "-vf",
    "scale=1:1,format=rgb24",
    "-f",
    "rawvideo",
    "-"
  ], { encoding: "buffer", maxBuffer: 1024 * 1024 }) as { stdout: Buffer };
  assert.equal(result.stdout.length, 3);
  return (result.stdout[0] + result.stdout[1] + result.stdout[2]) / 3;
}

async function exportedVideoHasAudio(videoPath: string): Promise<boolean> {
  const result = await execFileAsync(ffprobeBinary(), [
    "-v",
    "error",
    "-select_streams",
    "a:0",
    "-show_entries",
    "stream=codec_type",
    "-of",
    "csv=p=0",
    videoPath
  ]) as { stdout: string };
  return result.stdout.trim() === "audio";
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}
