import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import sharp from "sharp";
import { EditorSession } from "../src/app/editorSession.js";
import { ProjectStore } from "../src/app/projectStore.js";
import { saveRenderedVideo } from "../src/app/session/exportProject.js";
import { removeStaleTempDirectories } from "../src/core/files.js";
import { rawOpacityAt } from "../src/core/timeline.js";
import { ffmpegBinary } from "../src/media/binaries.js";
import { renderAudioSelectionWav, volumeFilter } from "../src/media/ffmpeg/audio.js";
import { createClip, createMediaManifest, createTrack } from "../src/core/types.js";

const execFileAsync = promisify(execFile);

async function writePng(filePath: string, color: { r: number; g: number; b: number }): Promise<void> {
  await sharp({ create: { width: 16, height: 16, channels: 3, background: color } }).png().toFile(filePath);
}

test("imports issued in parallel all reach the manifest", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-parallel-import-"));
  const projectPath = path.join(root, "Parallel.mapleflow");
  try {
    const imagePaths = ["one", "two", "three", "four"].map((name) => path.join(root, `${name}.png`));
    await Promise.all(imagePaths.map((imagePath, index) => writePng(imagePath, { r: index * 60, g: 40, b: 200 })));
    const store = await ProjectStore.open(projectPath, { createIfMissing: true });
    const session = new EditorSession(store);

    // An MCP client batching tool calls sends these at once.
    const imported = await Promise.all(imagePaths.map((imagePath) => session.importMedia({ source: { path: imagePath } })));

    const ids = imported.map((result) => result.mediaRef);
    assert.deepEqual(store.manifest.entries.map((entry) => entry.id).sort(), [...ids].sort());
    const reopened = await ProjectStore.open(projectPath);
    assert.equal(reopened.manifest.entries.length, 4, "every import must also be on disk");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a failing edit does not roll back an edit that succeeded alongside it", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-interleave-"));
  try {
    const store = await ProjectStore.open(path.join(root, "Interleave.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);

    // The NUL makes the caption file name invalid, so this edit fails after it
    // has already yielded to the event loop.
    const failing = session.addCaptions({
      mediaRef: "bad\u0000ref",
      entries: [{ startFrame: 0, durationFrames: 30, content: "Hello" }]
    });
    const succeeding = session.addTracks({ type: "video" });

    await assert.rejects(failing);
    await succeeding;
    assert.deepEqual(store.timeline.tracks.map((track) => track.type), ["video"], "the successful edit must survive");

    await session.undo();
    assert.equal(store.timeline.tracks.length, 0, "undo steps back over the successful edit");
    await assert.rejects(session.undo(), /No assistant edit to undo/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function sessionWithVideo(durationSeconds = 10): Promise<{ store: ProjectStore; session: EditorSession }> {
  const store = await ProjectStore.open();
  store.replaceManifest(createMediaManifest({
    entries: [
      { id: "take", name: "Take", type: "video", source: { external: { absolutePath: "C:/media/take.mp4" } }, duration: durationSeconds }
    ]
  }));
  return { store, session: new EditorSession(store) };
}

test("ripple delete by source seconds leaves a clip alone when the range is outside the part it shows", async () => {
  const { store, session } = await sessionWithVideo();
  // One piece of a cut-up take: it shows source seconds 5 to 8.
  const added = await session.addClips({
    entries: [{ mediaRef: "take", startFrame: 0, durationFrames: 90, trimStartFrame: 150 }]
  });
  const clipId = (added.addedClipIds as string[])[0];
  const clip = () => store.timeline.tracks[0].clips.map((entry) => [entry.startFrame, entry.durationFrames, entry.trimStartFrame]);

  // Silence found at 1-2 s and 9-9.5 s of the source belongs to other pieces.
  const before = await session.rippleDeleteRanges({ clipId, units: "seconds", ranges: [[1, 2]] });
  assert.equal(before.removedFrames, 0);
  assert.deepEqual(clip(), [[0, 90, 150]]);
  const after = await session.rippleDeleteRanges({ clipId, units: "seconds", ranges: [[9, 9.5]] });
  assert.equal(after.removedFrames, 0);
  assert.deepEqual(clip(), [[0, 90, 150]]);

  // A range that straddles the piece's edge only removes the overlap (5-6 s).
  const straddling = await session.rippleDeleteRanges({ clipId, units: "seconds", ranges: [[4, 6]] });
  assert.equal(straddling.removedFrames, 30);
  assert.deepEqual(clip(), [[0, 60, 180]]);
});

test("ripple delete rejects fractional frame ranges instead of storing fractional clip timing", async () => {
  const { store, session } = await sessionWithVideo();
  await session.addClips({ entries: [{ mediaRef: "take", startFrame: 0, durationFrames: 90 }] });

  await assert.rejects(
    session.rippleDeleteRanges({ trackIndex: 0, ranges: [[10.5, 20.25]] }),
    /ranges\[0\]\[0\] must be an integer/
  );
  const clipId = store.timeline.tracks[0].clips[0].id;
  await assert.rejects(
    session.rippleDeleteRanges({ clipId, ranges: [[10, 20.25]] }),
    /ranges\[0\]\[1\] must be an integer/
  );
  assert.deepEqual(
    store.timeline.tracks[0].clips.map((clip) => [clip.startFrame, clip.durationFrames]),
    [[0, 90]]
  );

  // Seconds are a real-valued unit and stay accepted.
  const removed = await session.rippleDeleteRanges({ clipId, units: "seconds", ranges: [[0.5, 1.25]] });
  assert.equal(removed.removedFrames, 23);
});

test("ripple deleting the head of a clip keeps its keyframed animation in step with the footage", async () => {
  const { store, session } = await sessionWithVideo();
  const added = await session.addClips({ entries: [{ mediaRef: "take", startFrame: 0, durationFrames: 60 }] });
  const clipId = (added.addedClipIds as string[])[0];
  // A two second fade from invisible to opaque.
  await session.setKeyframes({ clipId, property: "opacity", keyframes: [[0, 0, "linear"], [60, 1, "linear"]] });

  await session.rippleDeleteRanges({ trackIndex: 0, ranges: [[0, 30]] });

  const clip = store.timeline.tracks[0].clips[0];
  assert.deepEqual([clip.startFrame, clip.durationFrames, clip.trimStartFrame], [0, 30, 30]);
  // The surviving second half starts where the fade had got to, not at zero.
  assert.equal(rawOpacityAt(clip, 0), 0.5);
  assert.equal(rawOpacityAt(clip, 15), 0.75);
  assert.equal(rawOpacityAt(clip, 30), 1);
});

test("exports without an output path go to the user's Videos folder, not the working directory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-export-path-"));
  const home = path.join(root, "home");
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  try {
    await fs.mkdir(path.join(home, "Videos"), { recursive: true });
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    const { session } = await sessionWithVideo();
    await session.addClips({ entries: [{ mediaRef: "take", startFrame: 0, durationFrames: 30 }] });

    const exported = await session.exportProject({ mode: "xml" });
    assert.equal(exported.outputPath, path.join(home, "Videos", "Untitled Project-export.xml"));
    assert.match(await fs.readFile(exported.outputPath as string, "utf8"), /<xmeml/);

    // Without a Videos folder the home folder itself is used.
    await fs.rm(path.join(home, "Videos"), { recursive: true });
    const fallback = await session.exportProject({ mode: "fcpxml" });
    assert.equal(fallback.outputPath, path.join(home, "Untitled Project-export.fcpxml"));
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a project package export never replaces a folder or file that is not a project", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-export-guard-"));
  try {
    const { session } = await sessionWithVideo();
    // The caller meant "export into this folder" and left the mode at its default.
    const videosFolder = path.join(root, "Videos");
    await fs.mkdir(videosFolder);
    await fs.writeFile(path.join(videosFolder, "holiday.mp4"), "irreplaceable");
    await assert.rejects(session.exportProject({ outputPath: videosFolder }), /not a MapleFlow project/);
    assert.equal(await fs.readFile(path.join(videosFolder, "holiday.mp4"), "utf8"), "irreplaceable");

    const renderedFile = path.join(root, "final.mp4");
    await fs.writeFile(renderedFile, "previous render");
    await assert.rejects(
      session.exportProject({ mode: "mapleflow", outputPath: renderedFile }),
      /not a MapleFlow project/
    );
    assert.equal(await fs.readFile(renderedFile, "utf8"), "previous render");

    // Saving over an older copy of a project is still allowed.
    const packagePath = path.join(root, "Copy.mapleflow");
    await session.exportProject({ mode: "mapleflow", outputPath: packagePath });
    await session.addTracks({ type: "audio" });
    await session.exportProject({ mode: "mapleflow", outputPath: packagePath });
    const reopened = await ProjectStore.open(packagePath);
    assert.deepEqual(reopened.timeline.tracks.map((track) => track.type), ["audio"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function sessionWithRedStill(root: string): Promise<{ session: EditorSession; clipId: string }> {
  const imagePath = path.join(root, "red.png");
  await writePng(imagePath, { r: 255, g: 0, b: 0 });
  const store = await ProjectStore.open();
  const session = new EditorSession(store);
  await session.setProjectSettings({ width: 64, height: 36, fps: 30 });
  const imported = await session.importMedia({ source: { path: imagePath } });
  const added = await session.addClips({ entries: [{ mediaRef: imported.mediaRef, startFrame: 0, durationFrames: 30 }] });
  return { session, clipId: (added.addedClipIds as string[])[0] };
}

function previewImage(result: Record<string, unknown>): string {
  return (result.image as { base64: string }).base64;
}

test("undo drops cached preview frames of the state it reverts", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-undo-preview-"));
  try {
    const { session } = await sessionWithRedStill(root);
    const withClip = await session.renderPreviewFrame({ frame: 0 });

    await session.undo();

    const afterUndo = await session.renderPreviewFrame({ frame: 0 });
    assert.equal(afterUndo.cached, false, "the frame must be rendered again");
    assert.notEqual(previewImage(afterUndo), previewImage(withClip), "the red still is gone from the timeline");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a preview frame rendered while the timeline changes is not cached for the new timeline", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-preview-race-"));
  try {
    const { session, clipId } = await sessionWithRedStill(root);

    // The UI asks for a frame and, while FFmpeg is still working, an edit lands.
    const inFlight = session.renderPreviewFrame({ frame: 0 });
    await session.removeClips({ clipIds: [clipId] });
    const stale = await inFlight;

    const current = await session.renderPreviewFrame({ frame: 0 });
    assert.equal(current.cached, false, "the frame of the old timeline must not be reused");
    assert.notEqual(previewImage(current), previewImage(stale));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a cached waveform is reported with the same media type as a fresh one", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-waveform-cache-"));
  try {
    const audioPath = path.join(root, "tone.wav");
    await execFileAsync(ffmpegBinary(), ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", audioPath]);
    const store = await ProjectStore.open(path.join(root, "Waveform.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    const imported = await session.importMedia({ source: { path: audioPath } });

    const fresh = (await session.inspectMedia({ mediaRef: imported.mediaRef })).waveform as { base64: string; mediaType: string };
    const cached = (await session.inspectMedia({ mediaRef: imported.mediaRef })).waveform as { base64: string; mediaType: string };

    assert.equal(fresh.mediaType, "image/svg+xml");
    assert.match(Buffer.from(cached.base64, "base64").toString("utf8"), /^<svg /);
    // The UI builds a data: URL from this type; an SVG labelled PNG does not render.
    assert.equal(cached.mediaType, "image/svg+xml");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("the thumbnail cache only answers thumbnail requests", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-thumb-cache-"));
  try {
    const videoPath = path.join(root, "clip.mp4");
    await execFileAsync(ffmpegBinary(), [
      "-y", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=10:duration=3", "-pix_fmt", "yuv420p", videoPath
    ]);
    const store = await ProjectStore.open(path.join(root, "Thumbs.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    const { mediaRef } = await session.importMedia({ source: { path: videoPath } });
    const frames = async (args: Record<string, unknown>) =>
      (await session.inspectMedia({ mediaRef, includeWaveform: false, ...args })).visual as Array<{ base64: string }>;
    const width = async (frame: { base64: string }) => (await sharp(Buffer.from(frame.base64, "base64")).metadata()).width;

    // A small custom-size frame must not become the asset's thumbnail...
    assert.equal(await width((await frames({ maxFrames: 1, maxDimension: 32 }))[0]), 32);
    // ...the media panel's request creates it and is then served from the cache...
    assert.equal(await width((await frames({ maxFrames: 1 }))[0]), 160);
    assert.equal(await width((await frames({ maxFrames: 1 }))[0]), 160);
    // ...and an agent asking to see the clip still gets its six frames, every time.
    assert.equal((await frames({})).length, 6);
    assert.equal((await frames({})).length, 6);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("relinking an asset does not keep showing the previous file's thumbnail", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-relink-cache-"));
  try {
    const redPath = path.join(root, "red.png");
    const greenPath = path.join(root, "green.png");
    await writePng(redPath, { r: 255, g: 0, b: 0 });
    await writePng(greenPath, { r: 0, g: 255, b: 0 });
    const store = await ProjectStore.open(path.join(root, "Relink.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    const { mediaRef } = await session.importMedia({ source: { path: redPath } });
    const thumbnail = async () =>
      ((await session.inspectMedia({ mediaRef, maxFrames: 1 })).visual as Array<{ base64: string }>)[0].base64;

    const red = await thumbnail();
    assert.equal(await thumbnail(), red, "the second request is answered from the cache");

    await session.relinkMedia({ mediaRef, path: greenPath });
    const green = await thumbnail();
    assert.notEqual(green, red, "the thumbnail must come from the relinked file");

    await session.undo();
    assert.equal(await thumbnail(), red, "undoing the relink brings the first file's thumbnail back");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("inserting in the middle of a clip is refused instead of stacking two clips on one track", async () => {
  const { store, session } = await sessionWithVideo();
  const added = await session.addClips({ entries: [{ mediaRef: "take", startFrame: 0, durationFrames: 60 }] });
  const clipId = (added.addedClipIds as string[])[0];
  const layout = () => store.timeline.tracks[0].clips
    .map((clip) => [clip.startFrame, clip.durationFrames])
    .sort((a, b) => a[0] - b[0]);

  await assert.rejects(
    session.insertClips({ trackIndex: 0, atFrame: 30, entries: [{ mediaRef: "take", durationFrames: 20 }] }),
    /atFrame 30 is inside clip .* \(0\.\.60\)/
  );
  assert.deepEqual(layout(), [[0, 60]]);

  // Splitting first, as the message suggests, makes room at the cut.
  await session.splitClips({ splits: [{ clipId, atFrame: 30 }] });
  await session.insertClips({ trackIndex: 0, atFrame: 30, entries: [{ mediaRef: "take", durationFrames: 20 }] });
  assert.deepEqual(layout(), [[0, 30], [30, 20], [50, 30]]);
});

test("a relative import path is stored as an absolute one", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-relative-path-"));
  try {
    const imagePath = path.join(root, "still.png");
    const otherPath = path.join(root, "other.png");
    await writePng(imagePath, { r: 10, g: 20, b: 30 });
    await writePng(otherPath, { r: 30, g: 20, b: 10 });
    const store = await ProjectStore.open();
    const session = new EditorSession(store);

    // Valid now, but meaningless once the app is started from another folder.
    const { mediaRef } = await session.importMedia({ source: { path: path.relative(process.cwd(), imagePath) } });
    assert.deepEqual(store.manifest.entries[0].source, { external: { absolutePath: imagePath } });

    await session.relinkMedia({ mediaRef, path: path.relative(process.cwd(), otherPath) });
    assert.deepEqual(store.manifest.entries[0].source, { external: { absolutePath: otherPath } });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ripple delete cuts linked audio with its video and pairs up the pieces", async () => {
  const store = await ProjectStore.open();
  store.timeline.tracks.push(
    createTrack({
      id: "video",
      type: "video",
      clips: [createClip({ id: "v", mediaRef: "take", startFrame: 0, durationFrames: 300, linkGroupId: "pair" })]
    }),
    createTrack({
      id: "audio",
      type: "audio",
      clips: [
        createClip({ id: "a", mediaRef: "take", mediaType: "audio", sourceClipType: "video", startFrame: 0, durationFrames: 300, linkGroupId: "pair" })
      ]
    }),
    createTrack({
      id: "music",
      type: "audio",
      clips: [createClip({ id: "m", mediaRef: "song", mediaType: "audio", startFrame: 0, durationFrames: 300 })]
    })
  );
  const session = new EditorSession(store);

  const result = await session.rippleDeleteRanges({ clipId: "v", ranges: [[60, 90], [150, 180]] });
  assert.equal(result.removedFrames, 60);

  const [video, audio, music] = store.timeline.tracks;
  const spans = (clips: typeof video.clips) => clips.map((clip) => [clip.startFrame, clip.durationFrames]);
  assert.deepEqual(spans(video.clips), [[0, 60], [60, 60], [120, 120]]);
  assert.deepEqual(spans(audio.clips), spans(video.clips), "the linked audio must lose the same frames");
  assert.deepEqual(spans(music.clips), [[0, 300]], "an unlinked track is left alone");

  // Each video piece is linked to the audio piece under it and to nothing else.
  const groups = video.clips.map((clip) => clip.linkGroupId);
  assert.equal(new Set(groups).size, 3);
  assert.deepEqual(audio.clips.map((clip) => clip.linkGroupId), groups);

  const removed = await session.removeClips({ clipIds: [video.clips[1].id] });
  assert.equal((removed.removedClipIds as string[]).length, 2, "deleting one piece removes only its own audio");
  assert.deepEqual(spans(store.timeline.tracks[0].clips), [[0, 60], [120, 120]]);
});

function linkedPair(): ReturnType<typeof createTrack>[] {
  return [
    createTrack({
      id: "video",
      type: "video",
      clips: [
        createClip({ id: "v1", mediaRef: "take", startFrame: 0, durationFrames: 300, linkGroupId: "pair" }),
        createClip({ id: "v2", mediaRef: "take", startFrame: 300, durationFrames: 60 })
      ]
    }),
    createTrack({
      id: "audio",
      type: "audio",
      clips: [
        createClip({ id: "a1", mediaRef: "take", mediaType: "audio", sourceClipType: "video", startFrame: 0, durationFrames: 300, linkGroupId: "pair" })
      ]
    })
  ];
}

test("set_clip_properties keeps linked audio in step and refuses to overlap a neighbour", async () => {
  const store = await ProjectStore.open();
  store.timeline.tracks.push(...linkedPair());
  const session = new EditorSession(store);

  const shortened = await session.setClipProperties({ clipIds: ["v1"], durationFrames: 200, opacity: 0.5 });
  assert.deepEqual((shortened.updatedClipIds as string[]).sort(), ["a1", "v1"]);
  assert.equal(store.timeline.tracks[0].clips[0].durationFrames, 200);
  assert.equal(store.timeline.tracks[1].clips[0].durationFrames, 200, "the linked audio follows the new duration");
  assert.equal(store.timeline.tracks[1].clips[0].opacity, 1, "only timing is shared, not the look");

  await assert.rejects(
    session.setClipProperties({ clipIds: ["v1"], durationFrames: 400 }),
    /would overlap clip v2/
  );
  assert.equal(store.timeline.tracks[0].clips[0].durationFrames, 200, "a refused edit changes nothing");
});

test("deleting a folder also deletes the folders inside it", async () => {
  const store = await ProjectStore.open();
  const session = new EditorSession(store);
  const parent = (await session.createFolder({ name: "Shoot" })).id as string;
  const child = (await session.createFolder({ name: "Day 1", parentFolderId: parent })).id as string;
  const other = (await session.createFolder({ name: "Music" })).id as string;

  const deleted = await session.deleteFolder({ folderIds: [parent] });
  assert.deepEqual((deleted.deletedFolderIds as string[]).sort(), [parent, child].sort());
  assert.deepEqual(store.manifest.folders.map((folder) => folder.id), [other]);
});

test("an export path ending in a video extension is rendered as a video", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-export-mode-"));
  try {
    const store = await ProjectStore.open(path.join(root, "Mode.mapleflow"), { createIfMissing: true });
    const session = new EditorSession(store);
    await session.addTexts({ entries: [{ content: "Hi", startFrame: 0, durationFrames: 10 }] });

    const xml = await session.exportProject({ outputPath: path.join(root, "cut.fcpxml") });
    assert.equal(xml.mode, "fcpxml");
    const video = await session.exportProject({ outputPath: path.join(root, "cut.mp4") });
    assert.equal(video.mode, "video");
    assert.equal((await fs.stat(path.join(root, "cut.mp4"))).isFile(), true, "a video file, not a project folder");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("volume keyframes become a gain expression", () => {
  const clip = createClip({ id: "c", mediaRef: "m", mediaType: "audio", startFrame: 0, durationFrames: 90, volume: 0.5 });
  assert.equal(volumeFilter(clip, 30), "volume=0.5:precision=double");

  clip.volumeTrack = {
    keyframes: [
      { frame: 0, value: 0, interpolationOut: "linear" },
      { frame: 30, value: -12, interpolationOut: "hold" },
      { frame: 60, value: -6, interpolationOut: "smooth" }
    ]
  };
  assert.equal(
    volumeFilter(clip, 30),
    "volume='0.5*pow(10,(if(lt(t,0),0,if(lt(t,1),0+(-12)*((t-0)/1),if(lt(t,2),-12,-6))))/20)':eval=frame:precision=double"
  );
});

test("volume keyframes are audible in the rendered mix", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-session-volume-"));
  try {
    const tone = path.join(root, "tone.wav");
    await execFileAsync(ffmpegBinary(), [
      "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=16000", tone
    ]);
    const store = await ProjectStore.open();
    store.replaceManifest(
      createMediaManifest({
        entries: [{ id: "tone", name: "Tone", type: "audio", source: { external: { absolutePath: tone } }, duration: 2, hasAudio: true }]
      })
    );
    const clip = createClip({ id: "c", mediaRef: "tone", mediaType: "audio", startFrame: 0, durationFrames: 60 });
    // Full level for the first second, then 20 dB down.
    clip.volumeTrack = {
      keyframes: [
        { frame: 0, value: 0, interpolationOut: "hold" },
        { frame: 30, value: -20, interpolationOut: "hold" }
      ]
    };
    store.timeline.tracks.push(createTrack({ id: "a", type: "audio", clips: [clip] }));

    const mix = path.join(root, "mix.wav");
    await renderAudioSelectionWav(store.timeline, store.manifest, () => tone, ["c"], mix);
    const loud = await meanVolumeDb(mix, 0.1, 0.8);
    const quiet = await meanVolumeDb(mix, 1.1, 0.8);
    assert.ok(Math.abs(loud - quiet - 20) < 1, `expected a 20 dB drop, measured ${loud} dB then ${quiet} dB`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

async function meanVolumeDb(filePath: string, startSeconds: number, durationSeconds: number): Promise<number> {
  const { stderr } = await execFileAsync(ffmpegBinary(), [
    "-hide_banner", "-ss", String(startSeconds), "-t", String(durationSeconds), "-i", filePath,
    "-af", "volumedetect", "-f", "null", "-"
  ]);
  const match = stderr.match(/mean_volume:\s*(-?[\d.]+) dB/);
  assert.ok(match, "volumedetect reported no mean volume");
  return Number(match[1]);
}

test("a finished render is kept under another name when a player holds the destination open", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-save-render-"));
  try {
    const partial = path.join(dir, "trip.1234abcd.partial.mp4");
    const wanted = path.join(dir, "trip.mp4");
    await fs.writeFile(partial, "new render");
    await fs.writeFile(wanted, "old render, open in a player");
    await fs.writeFile(path.join(dir, "trip (2).mp4"), "an earlier fallback");
    const locked = async (from: string, to: string) => {
      if (to === wanted) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      await fs.rename(from, to);
    };

    const saved = await saveRenderedVideo(partial, wanted, locked);

    assert.equal(saved, path.join(dir, "trip (3).mp4"));
    assert.equal(await fs.readFile(saved, "utf8"), "new render");
    assert.equal(await fs.readFile(wanted, "utf8"), "old render, open in a player");
    assert.equal(await fs.readFile(path.join(dir, "trip (2).mp4"), "utf8"), "an earlier fallback");

    // Any other failure is reported, and the caller removes the partial file.
    await fs.writeFile(partial, "another render");
    const broken = async () => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    await assert.rejects(saveRenderedVideo(partial, wanted, broken), /rendered but could not be saved/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("scratch directories left by a killed run are removed once a day old, and nothing else is", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-stale-test-"));
  try {
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const make = async (name: string, old: boolean) => {
      const target = path.join(dir, name);
      await fs.mkdir(target);
      await fs.writeFile(path.join(target, "seg-0.mp4"), "x");
      if (old) {
        await fs.utimes(path.join(target, "seg-0.mp4"), twoDaysAgo, twoDaysAgo);
        await fs.utimes(target, twoDaysAgo, twoDaysAgo);
      }
      return target;
    };
    const stale = await make("mapleflow-render-Ab12Cd", true);
    const staleProxy = await make("mapleflow-webp-proxy-zz99ZZ", true);
    const running = await make("mapleflow-render-Xy34Zw", false);
    const someoneElses = await make("holiday-render-Ab12Cd", true);
    const project = await make("mapleflow-notes", true);
    // An old directory in which a file is still being written belongs to a running job.
    const growing = await make("mapleflow-mix-Qq11Ww", true);
    await fs.writeFile(path.join(growing, "mix.wav"), "still growing");

    const removed = await removeStaleTempDirectories({ directory: dir });

    assert.equal(removed, 2);
    const left = (await fs.readdir(dir)).sort();
    assert.deepEqual(left, [running, someoneElses, project, growing].map((p) => path.basename(p)).sort());
    assert.ok(!left.includes(path.basename(stale)) && !left.includes(path.basename(staleProxy)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
