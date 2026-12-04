import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import test from "node:test";
import sharp from "sharp";
import { EditorSession } from "../src/app/editorSession.js";
import { ProjectStore } from "../src/app/projectStore.js";
import { createClip, createTrack } from "../src/core/types.js";
import { startMapleFlowMcpHttpServer } from "../src/mcp/http.js";
import { IdIndex } from "../src/mcp/ids.js";
import { buildServerInstructions } from "../src/mcp/instructions.js";
import { defaultMcpEndpoint, resolveProjectPath, shouldAttach } from "../src/mcp/launch.js";
import { redirectStrayStdout } from "../src/mcp/stdio.js";
import { ffmpegBinary } from "../src/media/binaries.js";
import { autoThreshold, parseSilenceLog, refineSilence, type SilenceRange } from "../src/media/silence.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const stdioEntry = path.join(repoRoot, "dist", "src", "cli.js");
const installer = path.join(repoRoot, "scripts", "install-mcp.mjs");

const expectedTools = [
  "add_captions", "add_clips", "add_texts", "apply_color", "apply_effect", "change_speed", "clean_audio", "create_folder",
  "delete_folder", "delete_media", "detect_silence", "export_project", "fonts", "generate_image", "get_media",
  "get_timeline", "get_transcript", "group_clips", "import_media", "insert_clips", "inspect_media",
  "inspect_timeline", "measure_loudness", "move_clips", "move_to_folder", "presets", "relink_media", "remove_clips",
  "remove_tracks", "rename_folder", "rename_media", "ripple_delete_ranges", "set_clip_properties",
  "set_keyframes", "set_project_settings", "speech_models", "split_clips", "undo", "ungroup_clips"
];

type TextContent = { content: Array<{ type: string; text?: string }>; isError?: boolean };
type ClipRow = [string, string | null, number, number, Record<string, unknown>?];

function payload(result: unknown): Record<string, unknown> {
  const response = result as TextContent;
  const block = response.content.find((entry) => entry.type === "text");
  assert.ok(block?.text, "expected a text content block");
  assert.notEqual(response.isError, true, block.text);
  return JSON.parse(block.text) as Record<string, unknown>;
}

function errorText(result: unknown): string {
  const response = result as TextContent;
  assert.equal(response.isError, true, "expected the tool to fail");
  return response.content[0].text ?? "";
}

async function tempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `mapleflow-${prefix}-`));
}

/** Runs a test against an in-process HTTP server and a connected client. */
async function withServer(
  options: Parameters<typeof startMapleFlowMcpHttpServer>[0],
  work: (client: Client) => Promise<void>
): Promise<void> {
  const server = await startMapleFlowMcpHttpServer({ port: 0, ...options });
  const client = new Client({ name: "mapleflow-test", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    await work(client);
  } finally {
    await client.close();
    await server.close();
  }
}

/**
 * Presets, settings and speech models live under %LOCALAPPDATA%\MapleFlow.
 * Tests point it at a scratch directory so they never see the developer's own.
 */
async function withUserData(work: (directory: string) => Promise<void>): Promise<void> {
  const directory = await tempDir("userdata");
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = directory;
  try {
    await work(directory);
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function solidImage(directory: string, name = "still.png"): Promise<string> {
  const imagePath = path.join(directory, name);
  await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 90, b: 200 } } })
    .png()
    .toFile(imagePath);
  return imagePath;
}

/**
 * Spawns the shipped stdio entry point exactly the way Claude Code and Codex do,
 * so the test covers the real command line the installer writes.
 */
async function connectStdio(args: string[], env: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: "mapleflow-stdio-test", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [stdioEntry, "--stdio", ...args],
    // A client starts the server from wherever the user is working, never from the checkout.
    cwd: os.tmpdir(),
    env: {
      ...(process.env as Record<string, string>),
      MAPLEFLOW_MCP_ATTACH: "0",
      ...env
    },
    stderr: "ignore"
  });
  await client.connect(transport);
  return client;
}

test("server instructions state frame units, short IDs, track order and the open project", () => {
  const instructions = buildServerInstructions({ projectPath: "C:/projects/Demo.mapleflow" });
  assert.match(instructions, /FRAMES/);
  assert.match(instructions, /get_timeline/);
  assert.match(instructions, /get_media/);
  assert.match(instructions, /IDs are shortened/);
  // The export renderer treats a lower trackIndex as the foreground; an
  // inverted instruction makes agents stack overlays behind the footage.
  assert.match(instructions, /0 is the top layer/);
  assert.match(instructions, /createdTrackIds/);
  assert.match(instructions, /C:\/projects\/Demo\.mapleflow/);

  assert.match(buildServerInstructions({ projectPath: null }), /not saved/);
  assert.match(buildServerInstructions({ projectPath: null, attachment: "live" }), /MapleFlow window is open/);

  const withPresets = buildServerInstructions({
    projectPath: null,
    presets: [{ id: "tutorial", name: "Tutorial", description: "screen recordings" }]
  });
  assert.match(withPresets, /tutorial \(screen recordings\)/);
  assert.doesNotMatch(instructions, /presets hold/, "the preset line is only paid for when presets exist");
});

test("the server exposes exactly the implemented tools, each with an object schema", async () => {
  await withServer({}, async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), expectedTools);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object", `${tool.name} has no object input schema`);
      assert.ok(tool.description && tool.description.length > 10, `${tool.name} has no description`);
    }
    // Loose "any object" entries make a model guess field names; the schema must name them.
    const addClips = tools.find((tool) => tool.name === "add_clips");
    const entries = (addClips?.inputSchema.properties as Record<string, { items?: { properties?: object } }>).entries;
    assert.deepEqual(
      Object.keys(entries.items?.properties ?? {}).slice(0, 3),
      ["mediaRef", "startFrame", "durationFrames"]
    );
    assert.equal(client.getServerVersion()?.version, JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8")).version);
  });
});

test("get_timeline returns clips as rows and offers a summary", async () => {
  const store = await ProjectStore.open();
  store.timeline.tracks.push(
    createTrack({
      id: "track-1",
      type: "video",
      clips: [
        createClip({ id: "clip-1", mediaRef: "asset-1", startFrame: 5, durationFrames: 25 }),
        createClip({ id: "clip-2", mediaRef: "asset-1", startFrame: 30, durationFrames: 10, opacity: 0.5 })
      ]
    })
  );

  await withServer({ store }, async (client) => {
    const timeline = payload(await client.callTool({ name: "get_timeline", arguments: {} }));
    assert.equal(timeline.totalFrames, 40);
    assert.deepEqual(timeline.clipColumns, ["id", "mediaRef", "startFrame", "durationFrames", "props"]);
    const track = (timeline.tracks as Array<{ index: number; clips: ClipRow[] }>)[0];
    assert.equal(track.index, 0);
    assert.deepEqual(track.clips[0], ["clip-1", "asset-1", 5, 25]);
    assert.deepEqual(track.clips[1], ["clip-2", "asset-1", 30, 10, { opacity: 0.5 }]);
    assert.equal("canGenerate" in timeline, false);

    const summary = payload(await client.callTool({ name: "get_timeline", arguments: { detail: "summary" } }));
    const summarised = (summary.tracks as Array<Record<string, unknown>>)[0];
    assert.equal(summarised.clipCount, 2);
    assert.deepEqual(summarised.frameRange, [5, 40]);
    assert.equal("clips" in summarised, false);

    const none = payload(await client.callTool({ name: "get_timeline", arguments: { trackIndexes: [3] } }));
    assert.deepEqual(none.tracks, []);
  });
});

test("IDs are shortened in results and accepted back in either form", async () => {
  const directory = await tempDir("short-ids");
  const store = await ProjectStore.open();
  const session = new EditorSession(store);
  try {
    await withServer({ session }, async (client) => {
      const imported = payload(
        await client.callTool({ name: "import_media", arguments: { source: { path: await solidImage(directory) } } })
      );
      const shortRef = imported.mediaRef as string;
      const fullRef = store.manifest.entries[0].id;
      assert.equal(shortRef, fullRef.slice(0, 8));

      const added = payload(
        await client.callTool({
          name: "add_clips",
          arguments: { entries: [{ mediaRef: shortRef, startFrame: 0, durationFrames: 30 }] }
        })
      );
      const shortClip = (added.addedClipIds as string[])[0];
      const fullClip = store.timeline.tracks[0].clips[0].id;
      assert.equal(shortClip, fullClip.slice(0, 8));

      const timeline = payload(await client.callTool({ name: "get_timeline", arguments: {} }));
      const row = (timeline.tracks as Array<{ id: string; clips: ClipRow[] }>)[0].clips[0];
      assert.deepEqual(row.slice(0, 2), [shortClip, shortRef]);

      payload(await client.callTool({ name: "set_clip_properties", arguments: { clipIds: [shortClip], opacity: 0.4 } }));
      assert.equal(store.timeline.tracks[0].clips[0].opacity, 0.4);
      payload(await client.callTool({ name: "set_clip_properties", arguments: { clipIds: [fullClip], opacity: 0.8 } }));
      assert.equal(store.timeline.tracks[0].clips[0].opacity, 0.8);

      const media = payload(await client.callTool({ name: "get_media", arguments: {} }));
      assert.equal((media.entries as Array<{ id: string }>)[0].id, shortRef);
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("short IDs grow until unique and an ambiguous prefix is refused", () => {
  const first = "aaaaaaaa-1111-4111-8111-111111111111";
  const second = "aaaaaaaa-2222-4222-8222-222222222222";
  const text = "text:bbbbbbbb-3333-4333-8333-333333333333";
  const index = new IdIndex([first, second, text, "track-1"]);

  assert.equal(index.shorten(first), "aaaaaaaa-1");
  assert.equal(index.shorten(second), "aaaaaaaa-2");
  assert.equal(index.shorten(text), "text:bbbbbbbb");
  assert.equal(index.shorten("track-1"), "track-1", "IDs that are not UUIDs are left alone");
  assert.equal(index.expand("aaaaaaaa-2"), second);
  assert.equal(index.expand(first), first);
  assert.equal(index.expand("unknown-id"), "unknown-id", "unknown values reach the tool's own not-found error");
  assert.throws(() => index.expand("aaaaaaaa"), /matches 2 items/);
});

test("get_media is a compact listing that never inlines transcripts", async () => {
  const store = await ProjectStore.open();
  store.manifest.entries.push(
    {
      id: "video-1",
      name: "Interview take 2",
      type: "video",
      source: { external: { absolutePath: "C:/missing/interview.mp4" } },
      duration: 12.3456,
      sourceWidth: 1920,
      sourceHeight: 1080,
      sourceFPS: 29.97002997,
      hasAudio: true
    },
    {
      id: "subs-1",
      name: "Generated subtitles",
      type: "text",
      source: { project: { relativePath: "media/subs.json" } },
      duration: 4,
      transcriptSegments: [{ start: 0, end: 2, text: "Hello" }, { start: 2, end: 4, text: "there" }]
    }
  );

  await withServer({ store }, async (client) => {
    const media = payload(await client.callTool({ name: "get_media", arguments: {} }));
    const [video, subtitles] = media.entries as Array<Record<string, unknown>>;
    assert.deepEqual(video, {
      id: "video-1",
      name: "Interview take 2",
      type: "video",
      durationSeconds: 12.35,
      width: 1920,
      height: 1080,
      fps: 29.97,
      hasAudio: true,
      path: "C:/missing/interview.mp4",
      offline: true
    });
    assert.equal(subtitles.transcriptSegments, 2);
    assert.equal("folders" in media, false, "an empty folder list is not worth sending");

    const filtered = payload(await client.callTool({ name: "get_media", arguments: { query: "interview" } }));
    assert.equal((filtered.entries as unknown[]).length, 1);
    const byType = payload(await client.callTool({ name: "get_media", arguments: { type: "audio" } }));
    assert.deepEqual(byType.entries, []);
  });
});

test("add_captions takes transcript rows and returns the caption group", async () => {
  const store = await ProjectStore.open();
  await withServer({ store }, async (client) => {
    const captions = payload(
      await client.callTool({
        name: "add_captions",
        arguments: { rows: [[0, 1, "First"], [1, 2.5, "Second"]], offsetSeconds: 2, color: "#FFCC00" }
      })
    );
    assert.equal(typeof captions.captionGroupId, "string");
    assert.equal((captions.addedClipIds as string[]).length, 2);
    const [first, second] = store.timeline.tracks[0].clips;
    assert.equal(first.startFrame, 2 * store.timeline.fps);
    assert.equal(second.startFrame + second.durationFrames, 4.5 * store.timeline.fps);
    assert.equal(first.textContent, "First");

    // Caption clips are reported as one group, not as hundreds of clip rows.
    const timeline = payload(await client.callTool({ name: "get_timeline", arguments: {} }));
    const track = (timeline.tracks as Array<{ clips: unknown[]; captionGroups: Array<{ clipCount: number }> }>)[0];
    assert.deepEqual(track.clips, []);
    assert.equal(track.captionGroups[0].clipCount, 2);

    const framed = payload(
      await client.callTool({
        name: "add_captions",
        arguments: { trackIndex: 0, entries: [{ text: "Third", startFrame: 300, durationFrames: 15 }] }
      })
    );
    assert.equal((framed.addedClipIds as string[]).length, 1);
    assert.match(errorText(await client.callTool({ name: "add_captions", arguments: {} })), /rows or entries/);
  });
});

test("apply_color only advertises the controls the renderer honours", async () => {
  const store = await ProjectStore.open();
  store.timeline.tracks.push(
    createTrack({ id: "t", type: "video", clips: [createClip({ id: "c", mediaRef: "a", startFrame: 0, durationFrames: 10 })] })
  );
  await withServer({ store }, async (client) => {
    const { tools } = await client.listTools();
    const colour = tools.find((tool) => tool.name === "apply_color");
    assert.deepEqual(
      Object.keys(colour?.inputSchema.properties ?? {}).sort(),
      ["brightness", "clipIds", "contrast", "saturation"]
    );
    payload(await client.callTool({ name: "apply_color", arguments: { clipIds: ["c"], brightness: 0.1, saturation: 1.2 } }));
    const effect = store.timeline.tracks[0].clips[0].effects?.[0];
    assert.equal(effect?.type, "color");
    assert.deepEqual(effect?.params, { brightness: { value: 0.1 }, saturation: { value: 1.2 } });
  });
});

test("presets are saved, listed, used for text styles and applied to the project", async () => {
  await withUserData(async (userData) => {
    const store = await ProjectStore.open();
    await withServer({ store }, async (client) => {
      const empty = payload(await client.callTool({ name: "presets", arguments: { action: "list" } }));
      assert.deepEqual(empty.presets, []);

      const saved = payload(
        await client.callTool({
          name: "presets",
          arguments: {
            action: "save",
            preset: {
              name: "Night City",
              description: "Vertical night walks",
              project: { fps: 25, width: 1080, height: 1920 },
              textStyles: { title: { fontName: "Montserrat", fontSize: 120, color: "#ffcc00", transform: { centerY: 0.2 } } },
              rules: ["Hard cuts only.", "  ", "Open with a title card."]
            }
          }
        })
      );
      assert.equal(saved.id, "night-city");
      const onDisk = JSON.parse(
        await fs.readFile(path.join(userData, "MapleFlow", "presets", "night-city.json"), "utf8")
      ) as { rules: string[]; textStyles: { title: { color: string } } };
      assert.deepEqual(onDisk.rules, ["Hard cuts only.", "Open with a title card."]);
      assert.equal(onDisk.textStyles.title.color, "#FFCC00");

      const listed = payload(await client.callTool({ name: "presets", arguments: { action: "list" } }));
      assert.deepEqual(listed.presets, [{ id: "night-city", name: "Night City", description: "Vertical night walks" }]);

      const applied = payload(await client.callTool({ name: "presets", arguments: { action: "apply", id: "night-city" } }));
      assert.equal(store.timeline.fps, 25);
      assert.equal(store.timeline.width, 1080);
      assert.equal(store.timeline.height, 1920);
      assert.equal((applied.rules as string[]).length, 2);

      payload(
        await client.callTool({
          name: "add_texts",
          arguments: {
            preset: "night-city",
            style: "title",
            entries: [{ content: "Chapter one", startFrame: 0, durationFrames: 50, fontSize: 90 }]
          }
        })
      );
      const text = store.timeline.tracks[0].clips[0];
      assert.equal(text.textStyle?.fontName, "Montserrat");
      assert.equal(text.textStyle?.fontSize, 90, "a field set on the entry overrides the preset");
      assert.equal(text.transform.centerY, 0.2);

      assert.match(
        errorText(
          await client.callTool({
            name: "add_texts",
            arguments: { preset: "night-city", style: "caption", entries: [{ content: "x", startFrame: 60, durationFrames: 5 }] }
          })
        ),
        /no text style 'caption'. Available: title/
      );
      assert.match(
        errorText(await client.callTool({ name: "presets", arguments: { action: "save", id: "../evil", preset: { name: "x" } } })),
        /Invalid preset id/
      );

      // A later session is told the preset exists without loading its contents.
      assert.match(client.getInstructions() ?? "", /^(?![\s\S]*night-city)/, "this client connected before the preset existed");
      const deleted = payload(await client.callTool({ name: "presets", arguments: { action: "delete", id: "night-city" } }));
      assert.equal(deleted.deleted, true);
    });
  });
});

test("preset prompts are offered as commands", async () => {
  await withServer({}, async (client) => {
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((prompt) => prompt.name).sort(), ["edit_preset", "new_preset", "use_preset"]);
    const prompt = await client.getPrompt({ name: "new_preset", arguments: { name: "Shorts" } });
    const content = prompt.messages[0].content;
    assert.ok(content.type === "text" && /called "Shorts"/.test(content.text) && /presets tool/.test(content.text));
  });
});

test("without a speech model, get_transcript hands the choice to the user", async () => {
  await withUserData(async () => {
    const directory = await tempDir("no-model");
    const store = await ProjectStore.open();
    const session = new EditorSession(store);
    try {
      await withServer({ session }, async (client) => {
        const imported = payload(
          await client.callTool({ name: "import_media", arguments: { source: { path: await silentGapWav(directory) } } })
        );
        const failure = errorText(
          await client.callTool({ name: "get_transcript", arguments: { mediaRef: imported.mediaRef } })
        );
        assert.match(failure, /No speech model is installed/);
        assert.match(failure, /Do not choose for the user/);
        assert.match(failure, /large-v3-turbo-q5_0 \(547 MB\) - recommended/);
        assert.match(failure, /speech_models/);

        const listing = payload(await client.callTool({ name: "speech_models", arguments: { action: "list" } }));
        const models = listing.models as Array<{ id: string; installed: boolean; note: string }>;
        assert.equal(models.every((model) => model.installed === false && model.note.length > 0), true);
        assert.match(
          errorText(await client.callTool({ name: "speech_models", arguments: { action: "select", model: "tiny" } })),
          /not installed yet/
        );
      });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

test("detect_silence finds a pause and ripple_delete_ranges removes it", async () => {
  const directory = await tempDir("silence");
  const store = await ProjectStore.open();
  const session = new EditorSession(store);
  try {
    await withServer({ session }, async (client) => {
      const imported = payload(
        await client.callTool({ name: "import_media", arguments: { source: { path: await silentGapWav(directory) } } })
      );
      const fps = store.timeline.fps;
      const added = payload(
        await client.callTool({
          name: "add_clips",
          arguments: { entries: [{ mediaRef: imported.mediaRef, startFrame: 0, durationFrames: Math.round(3.5 * fps) }] }
        })
      );
      const clipId = (added.addedClipIds as string[])[0];

      const silence = payload(await client.callTool({ name: "detect_silence", arguments: { clipId } }));
      const ranges = silence.ranges as Array<[number, number]>;
      assert.equal(ranges.length, 1);
      // The tone stops at 1.0 s and resumes at 2.5 s; padding keeps 0.12 s on each side.
      assert.ok(Math.abs(ranges[0][0] - 1.12) < 0.06, `start ${ranges[0][0]}`);
      assert.ok(Math.abs(ranges[0][1] - 2.38) < 0.06, `end ${ranges[0][1]}`);

      const before = session.getTimeline().totalFrames as number;
      const removed = payload(
        await client.callTool({ name: "ripple_delete_ranges", arguments: { clipId, units: "seconds", ranges } })
      );
      assert.ok(Math.abs((removed.removedFrames as number) - Math.round(1.26 * fps)) <= 3);
      assert.equal(removed.totalFrames, before - (removed.removedFrames as number));

      assert.match(errorText(await client.callTool({ name: "detect_silence", arguments: {} })), /exactly one/);
    });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("silence log parsing reads every pause and closes one that runs to the end", () => {
  const log = [
    "[silencedetect @ 0x1] silence_start: 0",
    "[silencedetect @ 0x1] silence_end: 1.5 | silence_duration: 1.5",
    "[silencedetect @ 0x1] silence_start: 4.2",
    "[silencedetect @ 0x1] silence_end: 5 | silence_duration: 0.8",
    "[silencedetect @ 0x1] silence_start: 9"
  ].join("\n");
  const pauses = parseSilenceLog(log, 10);
  assert.deepEqual(pauses, [{ start: 0, end: 1.5 }, { start: 4.2, end: 5 }, { start: 9, end: 10 }]);
  // Without the length of the audio an unfinished pause cannot be closed.
  assert.equal(parseSilenceLog(log).length, 2);

  // Padding protects the words on each side; an edge has speech on one side only.
  const near = (actual: SilenceRange[], expected: Array<[number, number]>) => {
    assert.equal(actual.length, expected.length, JSON.stringify(actual));
    for (const [index, [start, end]] of expected.entries()) {
      assert.ok(Math.abs(actual[index].start - start) < 1e-9 && Math.abs(actual[index].end - end) < 1e-9, JSON.stringify(actual));
    }
  };
  near(refineSilence(pauses, { windowSeconds: 10, paddingSeconds: 0.1 }), [[0, 1.4], [4.3, 4.9], [9.1, 10]]);
  near(refineSilence([{ start: 1, end: 1.2 }], { paddingSeconds: 0.1 }), []);
});

test("silence settings shape the cut: edges, uneven padding and short sounds", () => {
  const pauses = [{ start: 0, end: 1.5 }, { start: 4, end: 5 }, { start: 5.1, end: 6 }, { start: 9, end: 10 }];
  const cut = (settings: Parameters<typeof refineSilence>[1]) =>
    refineSilence(pauses, { windowSeconds: 10, paddingSeconds: 0, ...settings })
      .map((range) => [Math.round(range.start * 100) / 100, Math.round(range.end * 100) / 100]);

  assert.deepEqual(cut({}), [[0, 1.5], [4, 5], [5.1, 6], [9, 10]]);
  // The start and end of the clip can be left exactly as recorded.
  assert.deepEqual(cut({ trimEdges: false }), [[4, 5], [5.1, 6]]);
  // More air after a sentence than before the next one.
  assert.deepEqual(cut({ keepAfterSpeechSeconds: 0.3, keepBeforeSpeechSeconds: 0.1, trimEdges: false }), [[4.3, 4.9], [5.4, 5.9]]);
  // A 0.1 s click between two pauses goes with them instead of surviving as a blip.
  assert.deepEqual(cut({ minSoundSeconds: 0.2, trimEdges: false }), [[4, 6]]);
});

test("the automatic threshold sits between noise and speech, and declines to guess without a gap", () => {
  const noise = Array.from({ length: 60 }, (_, index) => -52 + (index % 5));
  const speech = Array.from({ length: 140 }, (_, index) => -14 + (index % 7));
  const measured = autoThreshold([...noise, ...speech]);
  assert.equal(measured.note, undefined);
  assert.ok(measured.thresholdDb > -48 && measured.thresholdDb < -20, `threshold ${measured.thresholdDb}`);

  // Continuous speech has no quiet population: a threshold inside it would cut words.
  const allSpeech = autoThreshold(speech);
  assert.equal(allSpeech.thresholdDb, -35);
  assert.match(allSpeech.note ?? "", /No clear difference/);
});

test("detect_silence follows the caller's settings, a preset's, and reports what it applied", async () => {
  await withUserData(async () => {
    const directory = await tempDir("silence-settings");
    const store = await ProjectStore.open();
    const session = new EditorSession(store);
    try {
      await withServer({ session }, async (client) => {
        const imported = payload(
          await client.callTool({ name: "import_media", arguments: { source: { path: await silentGapWav(directory) } } })
        );
        const mediaRef = imported.mediaRef as string;
        const detect = async (settings: Record<string, unknown>) =>
          payload(await client.callTool({ name: "detect_silence", arguments: { mediaRef, ...settings } }));

        // The pause runs from 1.0 s to 2.5 s.
        const loose = await detect({ keepAfterSpeechSeconds: 0.4, keepBeforeSpeechSeconds: 0.1 });
        const [[start, end]] = loose.ranges as Array<[number, number]>;
        assert.ok(Math.abs(start - 1.4) < 0.06 && Math.abs(end - 2.4) < 0.06, `range ${start}..${end}`);
        assert.equal(loose.ofSeconds, 3.5);
        assert.ok(Math.abs((loose.longestSeconds as number) - 1) < 0.1);
        const applied = loose.settings as Record<string, unknown>;
        assert.equal(applied.thresholdDb, -35);
        assert.equal(applied.minSilenceSeconds, 0.6);
        assert.equal(applied.keepAfterSpeechSeconds, 0.4);

        // A pause shorter than the minimum is speech rhythm, not dead air.
        assert.deepEqual((await detect({ minSilenceSeconds: 2 })).ranges, []);

        // The threshold can be measured from the recording instead of given.
        const measured = await detect({ thresholdDb: "auto" });
        assert.equal((measured.ranges as unknown[]).length, 1);
        assert.equal(typeof (measured.settings as Record<string, unknown>).thresholdDb, "number");

        // A preset carries the user's taste; an explicit value still wins.
        await client.callTool({
          name: "presets",
          arguments: { action: "save", preset: { name: "Relaxed", silence: { minSilenceSeconds: 2, paddingSeconds: 0.3 } } }
        });
        assert.deepEqual((await detect({ preset: "relaxed" })).ranges, []);
        const overridden = await detect({ preset: "relaxed", minSilenceSeconds: 0.5 });
        const [[paddedStart, paddedEnd]] = overridden.ranges as Array<[number, number]>;
        assert.ok(Math.abs(paddedStart - 1.3) < 0.06 && Math.abs(paddedEnd - 2.2) < 0.06, `range ${paddedStart}..${paddedEnd}`);

        const stored = payload(await client.callTool({ name: "presets", arguments: { action: "apply", id: "relaxed" } }));
        assert.deepEqual(stored.silence, { minSilenceSeconds: 2, paddingSeconds: 0.3 });
        assert.match(
          errorText(
            await client.callTool({
              name: "presets",
              arguments: { action: "save", preset: { name: "Bad", silence: { paddingSeconds: -1 } } }
            })
          ),
          /paddingSeconds/
        );
      });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

/** 3.5 s mono WAV: a tone, 1.5 s of silence from 1.0 s, then the tone again. */
async function silentGapWav(directory: string): Promise<string> {
  const wavPath = path.join(directory, "gap.wav");
  await execFileAsync(ffmpegBinary(), [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "aevalsrc='if(between(t,1,2.5),0,0.5*sin(2*PI*440*t))':d=3.5:s=16000",
    wavPath
  ]);
  return wavPath;
}

test("add_clips opens the first lane of an empty project even when trackIndex is given", async () => {
  // Regression: an agent's very first call on a new project is add_clips with
  // trackIndex 0, and it used to fail with "out of range (0..0)".
  const directory = await tempDir("first-lane");
  const imagePath = path.join(directory, "still.png");
  await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 90, b: 200 } } })
    .png()
    .toFile(imagePath);

  const store = await ProjectStore.open();
  const session = new EditorSession(store);
  const server = await startMapleFlowMcpHttpServer({ port: 0, session });
  const client = new Client({ name: "mapleflow-first-lane-test", version: "0.1.0" });

  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    const imported = payload(await client.callTool({ name: "import_media", arguments: { source: { path: imagePath } } }));
    assert.equal(store.timeline.tracks.length, 0, "the project must start with no tracks");

    const added = payload(
      await client.callTool({
        name: "add_clips",
        arguments: { entries: [{ mediaRef: imported.mediaRef, trackIndex: 0, startFrame: 0, durationFrames: 60 }] }
      })
    );
    assert.equal((added.addedClipIds as string[]).length, 1);
    assert.equal((added.createdTrackIds as string[]).length, 1, "the missing lane must be reported as created");
    assert.equal(store.timeline.tracks[0].clips.length, 1);

    // An index that no created lane can satisfy still has to fail, and say why.
    const outOfRange = (await client.callTool({
      name: "add_clips",
      arguments: { entries: [{ mediaRef: imported.mediaRef, trackIndex: 6, startFrame: 120, durationFrames: 60 }] }
    })) as TextContent;
    assert.equal(outOfRange.isError, true);
    assert.match(outOfRange.content[0].text ?? "", /out of range \(0\.\.0\)/);
  } finally {
    await client.close();
    await server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("an out-of-range track index on an empty timeline says the timeline has no tracks", async () => {
  const server = await startMapleFlowMcpHttpServer({ port: 0 });
  const client = new Client({ name: "mapleflow-track-range-test", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    const result = (await client.callTool({
      name: "add_texts",
      arguments: { entries: [{ trackIndex: 0, startFrame: 0, durationFrames: 30, content: "Nope" }] }
    })) as TextContent;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text ?? "", /the timeline has no tracks yet/);
    assert.doesNotMatch(result.content[0].text ?? "", /\(0\.\.0\)/);
  } finally {
    await client.close();
    await server.close();
  }
});

test("inspect_media returns frames as image blocks, not base64 buried in JSON", async () => {
  // A base64 string inside a JSON payload is invisible to a model and costs
  // thousands of tokens; pictures have to arrive as MCP image content.
  const directory = await tempDir("inspect-visual");
  const imagePath = path.join(directory, "shot.png");
  await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 30, g: 140, b: 90 } } })
    .png()
    .toFile(imagePath);

  const store = await ProjectStore.open();
  const session = new EditorSession(store);
  const server = await startMapleFlowMcpHttpServer({ port: 0, session });
  const client = new Client({ name: "mapleflow-visual-test", version: "0.1.0" });

  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    const imported = payload(await client.callTool({ name: "import_media", arguments: { source: { path: imagePath } } }));

    const inspected = (await client.callTool({
      name: "inspect_media",
      arguments: { mediaRef: imported.mediaRef, maxFrames: 1, maxDimension: 64 }
    })) as { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> };

    const images = inspected.content.filter((block) => block.type === "image");
    assert.equal(images.length, 1, "the sampled frame must arrive as an image block");
    assert.equal(images[0].mimeType, "image/jpeg");
    assert.ok((images[0].data?.length ?? 0) > 100, "the image block must carry the frame data");

    const text = inspected.content.find((block) => block.type === "text")?.text ?? "";
    assert.equal(text.includes(images[0].data ?? ""), false, "the blob must not be duplicated in the JSON");
    const parsed = JSON.parse(text) as { asset: Record<string, unknown>; frames: Array<Record<string, unknown>> };
    assert.equal(parsed.asset.type, "image");
    assert.equal("offline" in parsed.asset, false);
    assert.deepEqual(parsed.frames, [{ image: 1, seconds: 0 }]);

    // Callers that only want metadata must be able to skip the pictures.
    const lean = (await client.callTool({
      name: "inspect_media",
      arguments: { mediaRef: imported.mediaRef, includeVisual: false, includeWaveform: false }
    })) as { content: Array<{ type: string }> };
    assert.equal(lean.content.some((block) => block.type === "image"), false);
  } finally {
    await client.close();
    await server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("MCP tool failures come back as isError results instead of transport errors", async () => {
  const server = await startMapleFlowMcpHttpServer({ port: 0 });
  const client = new Client({ name: "mapleflow-error-test", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    const missingMedia = (await client.callTool({
      name: "add_clips",
      arguments: { entries: [{ mediaRef: "nope", startFrame: 0, durationFrames: 10 }] }
    })) as TextContent;
    assert.equal(missingMedia.isError, true);
    assert.match(missingMedia.content[0].text ?? "", /nope/);

    const badClip = (await client.callTool({
      name: "set_keyframes",
      arguments: { clipId: "missing", property: "opacity", keyframes: [[0, 1]] }
    })) as TextContent;
    assert.equal(badClip.isError, true);
    assert.match(badClip.content[0].text ?? "", /Clip not found: missing/);
  } finally {
    await client.close();
    await server.close();
  }
});

test("MCP resources report the open project package", async () => {
  const directory = await tempDir("resource");
  const projectPath = path.join(directory, "Resource.mapleflow");
  const store = await ProjectStore.open(projectPath, { createIfMissing: true });
  const server = await startMapleFlowMcpHttpServer({ port: 0, store });
  const client = new Client({ name: "mapleflow-resource-test", version: "0.1.0" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
    const resources = await client.listResources();
    assert.equal(resources.resources.some((resource) => resource.uri === "mapleflow://project"), true);

    const read = await client.readResource({ uri: "mapleflow://project" });
    const contents = read.contents[0];
    assert.ok("text" in contents, "the project resource must be textual JSON");
    const info = JSON.parse(contents.text) as { projectPath: string; canSave: boolean };
    assert.equal(info.projectPath, projectPath);
    assert.equal(info.canSave, true);
  } finally {
    await client.close();
    await server.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("MCP server exposes OAuth protected resource metadata", async () => {
  const server = await startMapleFlowMcpHttpServer({ port: 0 });
  try {
    const response = await fetch(server.url.replace("/mcp", "/.well-known/oauth-protected-resource"));
    assert.equal(response.status, 200);
    const body = (await response.json()) as { resource?: unknown };
    assert.ok(typeof body.resource === "string");
    assert.equal(body.resource.startsWith("http://127.0.0.1:"), true);
  } finally {
    await server.close();
  }
});

test("stdio transport imports, edits and persists a project package on disk", async () => {
  const directory = await tempDir("stdio");
  const projectPath = path.join(directory, "Stdio.mapleflow");
  const imagePath = path.join(directory, "frame.png");
  await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 40, b: 40 } } })
    .png()
    .toFile(imagePath);

  const client = await connectStdio(["--project", projectPath, "--create"]);
  try {
    assert.match(client.getInstructions() ?? "", /FRAMES/);

    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), expectedTools);

    const imported = payload(await client.callTool({ name: "import_media", arguments: { source: { path: imagePath } } }));
    const mediaRef = imported.mediaRef as string;
    assert.equal(typeof mediaRef, "string");
    assert.equal(imported.type, "image");

    const media = payload(await client.callTool({ name: "get_media", arguments: {} }));
    assert.equal((media.entries as Array<{ id: string }>).some((entry) => entry.id === mediaRef), true);

    const added = payload(
      await client.callTool({
        name: "add_clips",
        arguments: { entries: [{ mediaRef, startFrame: 0, durationFrames: 48 }] }
      })
    );
    assert.equal((added.addedClipIds as string[]).length >= 1, true);

    const timeline = payload(await client.callTool({ name: "get_timeline", arguments: {} }));
    assert.equal(timeline.totalFrames, 48);

    // Every mutating tool saves, so a freshly opened store must see the edit.
    const reopened = await ProjectStore.open(projectPath);
    assert.equal(reopened.timeline.tracks.flatMap((track) => track.clips).length, 1);
    assert.equal(reopened.manifest.entries.length, 1);

    const undone = payload(await client.callTool({ name: "undo", arguments: {} }));
    assert.ok(undone);
    const afterUndo = payload(await client.callTool({ name: "get_timeline", arguments: {} }));
    assert.equal(afterUndo.totalFrames, 0);
  } finally {
    await client.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("stdio transport bridges to a running MapleFlow session instead of a second copy", async () => {
  const directory = await tempDir("bridge");
  const projectPath = path.join(directory, "Live.mapleflow");
  const store = await ProjectStore.open(projectPath, { createIfMissing: true });
  store.timeline.tracks.push(createTrack({ id: "live-track", type: "video", clips: [] }));
  const session = new EditorSession(store);

  const live = await startMapleFlowMcpHttpServer({ port: 0, session });
  const client = await connectStdio(["--attach", "--attach-url", live.url], { MAPLEFLOW_MCP_ATTACH: "1" });
  try {
    assert.match(client.getInstructions() ?? "", /MapleFlow window is open/);

    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), expectedTools);
    const prompts = await client.listPrompts();
    assert.equal(prompts.prompts.some((prompt) => prompt.name === "new_preset"), true, "prompts must cross the bridge");

    const added = payload(
      await client.callTool({
        name: "add_texts",
        arguments: { entries: [{ trackIndex: 0, startFrame: 12, durationFrames: 30, content: "Bridged" }] }
      })
    );
    const clipId = (added.addedClipIds as string[])[0];
    assert.equal(typeof clipId, "string");

    // The edit must land in the in-process session the UI is holding, not in a
    // detached re-read of the package.
    const clips = store.timeline.tracks.flatMap((track) => track.clips);
    assert.equal(clips.some((clip) => clip.id.startsWith(clipId)), true);
    assert.equal(session.getTimeline().totalFrames, 42);

    const resources = await client.listResources();
    assert.equal(resources.resources.some((resource) => resource.uri === "mapleflow://project"), true);
  } finally {
    await client.close();
    await live.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("stdio transport keeps stdout free of anything that is not JSON-RPC", () => {
  const stderrWrites: string[] = [];
  const realStderrWrite = process.stderr.write.bind(process.stderr);

  process.stderr.write = ((chunk: unknown) => {
    stderrWrites.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const guard = redirectStrayStdout();
  try {
    console.log("stray diagnostic");
    process.stdout.write("another stray\n");
  } finally {
    guard.restore();
    process.stderr.write = realStderrWrite;
  }

  assert.equal(stderrWrites.join("").includes("stray diagnostic"), true);
  assert.equal(stderrWrites.join("").includes("another stray"), true);
  // The transport still gets a private channel onto the real stdout, and the
  // guard hands the global stream back untouched.
  assert.equal(typeof guard.channel.write, "function");
  assert.equal(typeof process.stdout.write, "function");
});

test("project resolution prefers the argument, then the environment", async () => {
  const directory = await tempDir("resolve");
  const explicit = path.join(directory, "Explicit.mapleflow");
  const fromEnvironment = path.join(directory, "Environment.mapleflow");
  const previous = process.env.MAPLEFLOW_PROJECT;
  process.env.MAPLEFLOW_PROJECT = fromEnvironment;
  try {
    const argument = await resolveProjectPath({ projectPath: explicit });
    assert.equal(argument.projectPath, path.resolve(explicit));
    assert.equal(argument.source, "argument");
    assert.equal(argument.createIfMissing, true);

    const environment = await resolveProjectPath();
    assert.equal(environment.projectPath, path.resolve(fromEnvironment));
    assert.equal(environment.source, "environment");
  } finally {
    if (previous === undefined) delete process.env.MAPLEFLOW_PROJECT;
    else process.env.MAPLEFLOW_PROJECT = previous;
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("attach defaults to on and can be disabled through the environment", () => {
  const previous = process.env.MAPLEFLOW_MCP_ATTACH;
  try {
    delete process.env.MAPLEFLOW_MCP_ATTACH;
    assert.equal(shouldAttach(), true);
    process.env.MAPLEFLOW_MCP_ATTACH = "0";
    assert.equal(shouldAttach(), false);
    assert.equal(shouldAttach({ attach: true }), true);
    assert.match(defaultMcpEndpoint(), /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  } finally {
    if (previous === undefined) delete process.env.MAPLEFLOW_MCP_ATTACH;
    else process.env.MAPLEFLOW_MCP_ATTACH = previous;
  }
});

test("the installer registers, re-registers and removes the server and the skill", async () => {
  const home = await tempDir("install-home");
  const environment = { ...process.env, USERPROFILE: home, HOME: home } as Record<string, string>;
  const codexConfig = path.join(home, ".codex", "config.toml");
  const claudeConfig = path.join(home, ".claude.json");

  try {
    await fs.mkdir(path.join(home, ".codex"), { recursive: true });
    await fs.writeFile(codexConfig, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = \'node\'\nargs = []\n', "utf8");
    await fs.writeFile(claudeConfig, JSON.stringify({ numStartups: 3, mcpServers: { other: { command: "node" } } }), "utf8");

    // No target flags: the default is everything a Claude Code or Codex user needs.
    await execFileAsync(process.execPath, [installer], { env: environment });
    const skill = await fs.readFile(path.join(home, ".claude", "skills", "mapleflow", "SKILL.md"), "utf8");
    assert.match(skill, /^---\r?\nname: mapleflow\r?\n/);

    const codex = await fs.readFile(codexConfig, "utf8");
    assert.match(codex, /\[mcp_servers\.mapleflow\]/);
    assert.match(codex, /--stdio/);
    assert.match(codex, /\[mcp_servers\.other\]/, "an unrelated server must survive");
    assert.match(codex, /model = "gpt-5"/, "unrelated settings must survive");

    const claude = JSON.parse(await fs.readFile(claudeConfig, "utf8")) as {
      numStartups: number;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.equal(claude.numStartups, 3, "unrelated Claude settings must survive");
    assert.ok(claude.mcpServers.other, "an unrelated server must survive");
    assert.equal(claude.mcpServers.mapleflow.args.includes("--stdio"), true);

    // Re-running must be idempotent rather than appending a second block.
    await execFileAsync(process.execPath, [installer, "--codex", "--claude-user"], { env: environment });
    const rerun = await fs.readFile(codexConfig, "utf8");
    assert.equal(rerun.match(/\[mcp_servers\.mapleflow\]/g)?.length, 1);

    await execFileAsync(process.execPath, [installer, "--uninstall"], { env: environment });
    await assert.rejects(fs.stat(path.join(home, ".claude", "skills", "mapleflow")));
    assert.equal(/\[mcp_servers\.mapleflow\]/.test(await fs.readFile(codexConfig, "utf8")), false);
    const removed = JSON.parse(await fs.readFile(claudeConfig, "utf8")) as { mcpServers: Record<string, unknown> };
    assert.equal("mapleflow" in removed.mcpServers, false);
    assert.ok(removed.mcpServers.other);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("a preset caption style carries its box, shadow and outline to the captions", async () => {
  await withUserData(async () => {
    const store = await ProjectStore.open();
    await withServer({ store }, async (client) => {
      const saved = payload(
        await client.callTool({
          name: "presets",
          arguments: {
            action: "save",
            preset: {
              name: "Boxed",
              textStyles: {
                caption: {
                  fontSize: 60,
                  color: "#101010",
                  shadow: false,
                  outline: false,
                  box: { color: "#f0f0f0", opacity: 0.9, paddingX: 20, paddingY: 8, radius: 10 }
                }
              }
            }
          }
        })
      ) as { textStyles: { caption: { box: Record<string, unknown>; shadow: boolean } } };
      assert.deepEqual(saved.textStyles.caption.box, { color: "#F0F0F0", opacity: 0.9, paddingX: 20, paddingY: 8, radius: 10 });
      assert.equal(saved.textStyles.caption.shadow, false);

      payload(
        await client.callTool({
          name: "add_captions",
          arguments: { preset: "boxed", style: "caption", rows: [[0, 1, "ONE"], [1, 2, "TWO"]], box: { radius: 0 } }
        })
      );
      for (const clip of store.timeline.tracks[0].clips) {
        assert.equal(clip.textStyle?.shadow.enabled, false);
        assert.equal(clip.textStyle?.border.enabled, false);
        assert.equal(clip.textStyle?.background.enabled, true);
        assert.equal(clip.textStyle?.background.color.a, 0.9);
        assert.equal(clip.textStyle?.background.paddingX, 20);
        // A box passed with the call replaces the preset's box field by field.
        assert.equal(clip.textStyle?.background.radius, 0);
      }

      assert.match(
        errorText(
          await client.callTool({
            name: "presets",
            arguments: { action: "save", preset: { name: "Bad", textStyles: { caption: { box: { opacity: 3 } } } } }
          })
        ),
        /opacity/
      );
    });
  });
});

test("word timing puts punctuation and split words back together", async () => {
  const { joinWordPieces } = await import("../src/media/whisper.js");
  const row = (start: number, end: number, text: string) => ({ start, end, text });
  assert.deepEqual(
    joinWordPieces([
      row(0, 0.4, "2001"), row(0.4, 0.42, ":"), row(0.5, 0.6, "l'"), row(0.6, 0.8, "ha"), row(0.8, 1.1, " storto"),
      row(1.1, 1.12, ","), row(1.3, 1.5, "("), row(1.5, 1.8, "forse"), row(1.8, 1.82, ")"), row(1.9, 1.9, "  ")
    ]),
    [row(0, 0.42, "2001:"), row(0.5, 0.8, "l'ha"), row(0.8, 1.12, "storto,"), row(1.3, 1.82, "(forse)")]
  );
});

test("a preset's folders list the newest recordings and receive the exports", async () => {
  await withUserData(async () => {
    const root = await tempDir("folders");
    const input = path.join(root, "raw");
    const output = path.join(root, "finished", "reels");
    await fs.mkdir(input, { recursive: true });
    for (const [name, daysAgo] of [["old.mp4", 3], ["new.mov", 1], ["notes.txt", 0]] as const) {
      await fs.writeFile(path.join(input, name), "x");
      const when = new Date(Date.now() - daysAgo * 86_400_000);
      await fs.utimes(path.join(input, name), when, when);
    }
    const store = await ProjectStore.open();
    await withServer({ store }, async (client) => {
      const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
      assert.match(
        errorText(await call("presets", { action: "save", preset: { name: "Bad", folders: { input: "raw" } } })),
        /full folder path/
      );
      payload(
        await call("presets", {
          action: "save",
          preset: {
            name: "Trips",
            folders: { input, output },
            textStyles: { caption: { fontSize: 60 }, title: { fontName: "Georgia" } }
          }
        })
      );
      const applied = payload(await call("presets", { action: "apply", id: "trips" }));
      assert.deepEqual(applied.folders, { input, output });
      assert.deepEqual(
        (applied.inputFiles as Array<{ path: string }>).map((file) => path.basename(file.path)),
        ["new.mov", "old.mp4"],
        "media files only, newest first"
      );
      assert.deepEqual(applied.chooseFontFor, ["caption"], "a style without a font is chosen per video");

      // A bare name, and no name at all, both land in the preset's folder, which is created on demand.
      const named = payload(await call("export_project", { outputPath: "cut.xml" }));
      assert.equal(named.outputPath, path.join(output, "cut.xml"));
      const unnamed = payload(await call("export_project", { mode: "fcpxml" }));
      assert.equal(path.dirname(unnamed.outputPath as string), output);
      assert.deepEqual((await fs.readdir(output)).sort(), ["cut.xml", path.basename(unnamed.outputPath as string)].sort());
      // A full path is always respected.
      const elsewhere = path.join(root, "elsewhere.xml");
      assert.equal(payload(await call("export_project", { outputPath: elsewhere })).outputPath, elsewhere);

      // A missing input folder is reported without failing the apply.
      await fs.rm(input, { recursive: true });
      const again = payload(await call("presets", { action: "apply", id: "trips" }));
      assert.match(again.inputFolderProblem as string, /does not exist/);
    });
    await fs.rm(root, { recursive: true, force: true });
  });
});

test("fonts lists what is installed and draws a sheet to choose from", { skip: process.platform !== "win32" }, async () => {
  const root = await tempDir("font-sheet");
  await withServer({}, async (client) => {
    const listed = payload(await client.callTool({ name: "fonts", arguments: { action: "list", query: "arial" } }));
    assert.ok((listed.fonts as string[]).includes("Arial"), "Arial ships with Windows");
    assert.ok((listed.fonts as string[]).every((font) => /arial/i.test(font)));

    const outputPath = path.join(root, "sheet.png");
    const result = await client.callTool({
      name: "fonts",
      arguments: { action: "preview", fontNames: ["Arial", "Georgia", "Surely Not Installed"], sample: "Ljubljana, day 1", outputPath }
    });
    const preview = payload(result);
    assert.deepEqual(preview.shown, ["Arial", "Georgia"]);
    assert.deepEqual(preview.notInstalled, ["Surely Not Installed"]);
    assert.equal(preview.image, outputPath);
    assert.equal((result as TextContent).content.filter((block) => block.type === "image").length, 1);

    // One row per font, and the two rows are not the same drawing.
    const { data, info } = await sharp(outputPath).greyscale().raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.height % 2, 0);
    const half = (info.height / 2) * info.width;
    const top = data.subarray(0, half);
    const bottom = data.subarray(half);
    assert.ok(top.some((value) => value > 200) && bottom.some((value) => value > 200), "both rows carry text");
    assert.notDeepEqual(top, bottom);
  });
  await fs.rm(root, { recursive: true, force: true });
});

test("add_clips without a track finds room, or makes a lane: music under a voice, a cutaway over footage", async () => {
  const directory = await tempDir("room");
  const voice = await silentGapWav(directory);
  const music = path.join(directory, "music.wav");
  await fs.copyFile(voice, music);
  const still = await solidImage(directory);
  const store = await ProjectStore.open();
  await withServer({ store }, async (client) => {
    const call = async (name: string, args: Record<string, unknown>) => payload(await client.callTool({ name, arguments: args }));
    const importOf = async (file: string) => (await call("import_media", { source: { path: file } })).mediaRef as string;
    const [voiceRef, musicRef, stillRef] = [await importOf(voice), await importOf(music), await importOf(still)];
    const kinds = () => store.timeline.tracks.map((track) => `${track.type}:${track.clips.length}`);

    await call("add_clips", { entries: [{ mediaRef: voiceRef, startFrame: 0, durationFrames: 60 }] });
    assert.deepEqual(kinds(), ["audio:1"]);

    // The same range again: a second audio lane below the first, and the result says so.
    const bed = await call("add_clips", { entries: [{ mediaRef: musicRef, startFrame: 0, durationFrames: 60 }] });
    assert.deepEqual(kinds(), ["audio:1", "audio:1"]);
    // Results carry short IDs.
    assert.ok(store.timeline.tracks[1].id.startsWith((bed.createdTrackIds as string[])[0]));
    assert.equal((bed.createdTrackIds as string[]).length, 1);

    // Where the first lane is free again, no lane is added.
    const later = await call("add_clips", { entries: [{ mediaRef: musicRef, startFrame: 60, durationFrames: 30 }] });
    assert.deepEqual(kinds(), ["audio:2", "audio:1"]);
    assert.deepEqual(later.createdTrackIds, []);

    // Pictures stack upwards: the cutaway lands on a new top lane.
    await call("add_clips", { entries: [{ mediaRef: stillRef, startFrame: 0, durationFrames: 60 }] });
    const cutaway = await call("add_clips", { entries: [{ mediaRef: stillRef, startFrame: 10, durationFrames: 20 }] });
    assert.deepEqual(kinds(), ["video:1", "video:1", "audio:2", "audio:1"]);
    assert.ok(store.timeline.tracks[0].id.startsWith((cutaway.createdTrackIds as string[])[0]));
    assert.equal((cutaway.createdTrackIds as string[]).length, 1);
    assert.equal(store.timeline.tracks[0].clips[0].startFrame, 10);

    // A named track is a decision: an occupied range there is still refused.
    assert.match(
      errorText(await client.callTool({
        name: "add_clips",
        arguments: { entries: [{ mediaRef: stillRef, trackIndex: 1, startFrame: 0, durationFrames: 10 }] }
      })),
      /overlaps an existing clip/
    );
  });
  await fs.rm(directory, { recursive: true, force: true });
});

test("the local servers refuse requests that a web page could have made", async () => {
  const { isLocalRequest } = await import("../src/core/localRequests.js");
  const request = (headers: Record<string, string>) => ({ headers }) as unknown as http.IncomingMessage;
  assert.equal(isLocalRequest(request({ host: "127.0.0.1:19789" }), "127.0.0.1"), true, "Claude Code, Codex");
  assert.equal(isLocalRequest(request({ host: "localhost:19789", origin: "http://localhost:5173" }), "127.0.0.1"), true);
  assert.equal(isLocalRequest(request({ host: "[::1]:19789" }), "127.0.0.1"), true);
  assert.equal(isLocalRequest(request({ host: "evil.example:19789" }), "127.0.0.1"), false, "DNS rebinding");
  assert.equal(isLocalRequest(request({ host: "127.0.0.1:19789", origin: "https://evil.example" }), "127.0.0.1"), false, "a page fetching localhost");
  assert.equal(isLocalRequest(request({ host: "127.0.0.1:19789", origin: "null" }), "127.0.0.1"), false, "a sandboxed frame");
  assert.equal(isLocalRequest(request({}), "127.0.0.1"), false);
  assert.equal(isLocalRequest(request({ host: "192.168.1.20:19789" }), "0.0.0.0"), true, "serving the network was the user's choice");

  // And on the wire: the same endpoint answers a local client and turns the page away.
  const server = await startMapleFlowMcpHttpServer({ port: 0 });
  const status = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const url = new URL(server.url);
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const outgoing = http.request(
        {
          host: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Content-Length": Buffer.byteLength(body),
            ...headers
          }
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode ?? 0));
        }
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  try {
    assert.equal(await status({}), 200);
    assert.equal(await status({ Host: "evil.example" }), 403);
    assert.equal(await status({ Origin: "https://evil.example" }), 403);
  } finally {
    await server.close();
  }
});

test("whisper gets one thread per physical core, within sensible bounds", async () => {
  const { whisperThreads } = await import("../src/media/whisperServer.js");
  assert.equal(whisperThreads(4), 4);
  assert.equal(whisperThreads(8), 4);
  assert.equal(whisperThreads(16), 8);
  assert.equal(whisperThreads(32), 16);
  assert.equal(whisperThreads(128), 16);
});

test("change_speed plays the whole edit faster, and undo brings the old pace back", async () => {
  const directory = await tempDir("speed");
  const voice = await silentGapWav(directory);
  const store = await ProjectStore.open();
  await withServer({ store }, async (client) => {
    const call = async (name: string, args: Record<string, unknown>) => payload(await client.callTool({ name, arguments: args }));
    const voiceRef = (await call("import_media", { source: { path: voice } })).mediaRef as string;
    await call("add_clips", { entries: [{ mediaRef: voiceRef, startFrame: 0, durationFrames: 33 }] });

    const faster = await call("change_speed", { factor: 1.1 });
    assert.equal(faster.totalFramesBefore, 33);
    assert.equal(faster.totalFrames, 30);
    assert.equal(store.timeline.tracks[0].clips[0].speed, 1.1);

    await call("undo", {});
    assert.equal(store.timeline.tracks[0].clips[0].durationFrames, 33);
    assert.equal(store.timeline.tracks[0].clips[0].speed, 1);
  });
  await fs.rm(directory, { recursive: true, force: true });
});

test("measure_loudness reads what a clip plays, so a quiet voice can be raised by the right amount", async () => {
  const { parseLoudness } = await import("../src/media/loudness.js");
  assert.deepEqual(
    parseLoudness("Summary:\n\n  Integrated loudness:\n    I:         -27.4 LUFS\n    Threshold: -37.4 LUFS\n\n  Sample peak:\n    Peak:       -9.1 dBFS\n"),
    { loudnessLufs: -27.4, peakDb: -9.1 }
  );
  assert.deepEqual(parseLoudness("Summary:\n    I:         -70.0 LUFS\n  Sample peak:\n    Peak:       -inf dBFS\n"), {}, "silence has no reading");

  const directory = await tempDir("loudness");
  const tone = path.join(directory, "tone.wav");
  await execFileAsync(ffmpegBinary(), ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", tone]);
  const store = await ProjectStore.open();
  await withServer({ store }, async (client) => {
    const call = async (name: string, args: Record<string, unknown>) => payload(await client.callTool({ name, arguments: args }));
    const toneRef = (await call("import_media", { source: { path: tone } })).mediaRef as string;
    const added = await call("add_clips", { entries: [{ mediaRef: toneRef, startFrame: 0, durationFrames: 60 }] });
    const clipId = (added.addedClipIds as string[])[0];
    const reading = async () => ((await call("measure_loudness", { clipIds: [clipId] })).clips as Array<[string, number, number]>)[0];

    const [, loudness, peak] = await reading();
    assert.ok(loudness < -10 && loudness > -30, `a plain tone, got ${loudness} LUFS`);
    // The tone is an eighth of full scale (-18 dBFS); a mono source loses 3 dB on each of the two speakers.
    assert.ok(Math.abs(peak - -21.07) < 0.3, `got ${peak} dBFS`);

    // +12 dB is four times the gain: more than the old limit of two allowed.
    await call("set_clip_properties", { clipIds: [clipId], volume: 4 });
    const [, louder, louderPeak] = await reading();
    assert.ok(Math.abs(louder - loudness - 12.04) < 0.3, `12 dB louder, got ${louder - loudness}`);
    assert.ok(Math.abs(louderPeak - peak - 12.04) < 0.3);

    assert.match(
      errorText(await client.callTool({ name: "set_clip_properties", arguments: { clipIds: [clipId], volume: 9 } })),
      /volume|8/
    );
  });
  await fs.rm(directory, { recursive: true, force: true });
});
