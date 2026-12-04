// End-to-end smoke test for the editor front end.
//
// Starts the UI server from the compiled output against a throwaway project,
// loads the page in a hidden Electron window and drives the real DOM. Nothing
// type-checks the browser JavaScript, so this is what catches a missing import
// or a handler that was never wired.
//
//   npm run build
//   npx electron scripts/smoke-ui.mjs [--skip-export] [--json=<report.json>] [--log=<progress.log>] [--root=<checkout>]
//
// Exits 0 when every step passed without a console error or failed request.
// A shell that itself runs inside Electron (an editor's terminal, for example)
// exports ELECTRON_RUN_AS_NODE; clear it first or Electron starts as plain Node.
//
// The run is sandboxed: LOCALAPPDATA and Electron's userData are redirected to
// a fresh temp directory and the companion MCP endpoint is never started.
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { app, BrowserWindow, ipcMain, session } from "electron";

const execFileAsync = promisify(execFile);
const argument = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const root = path.resolve(argument("root") ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const reportPath = argument("json");
const skipExport = process.argv.includes("--skip-export");
const logPath = argument("log");

// Progress goes to stdout and, when asked, to a file that survives a hung run.
function say(line) {
  console.log(line);
  if (logPath) appendFileSync(logPath, `${line}\n`);
}

// Everything before the ready event has to stay synchronous: Electron does not
// emit "ready" until an ES module entry point has finished evaluating.
const sandbox = mkdtempSync(path.join(os.tmpdir(), "mapleflow-smoke-"));
process.env.LOCALAPPDATA = path.join(sandbox, "localappdata");
mkdirSync(process.env.LOCALAPPDATA, { recursive: true });
app.setPath("userData", path.join(sandbox, "electron"));
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");

const problems = [];
const warnings = [];
const steps = [];
let win;
let server;

function isLocal(url) {
  return Boolean(server) && url.startsWith(server.url);
}

async function page(expression) {
  return win.webContents.executeJavaScript(`(async () => { ${expression} })()`, true);
}

async function waitFor(expression, { timeout = 12000, label = expression } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await page(`return (${expression});`);
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function click(selector) {
  const found = await page(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return false;
    node.click();
    return true;
  `);
  if (!found) throw new Error(`No element matches ${selector}`);
}

async function setValue(selector, value, events = ["input", "change"]) {
  const found = await page(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return false;
    node.value = ${JSON.stringify(String(value))};
    for (const type of ${JSON.stringify(events)}) node.dispatchEvent(new Event(type, { bubbles: true }));
    return true;
  `);
  if (!found) throw new Error(`No element matches ${selector}`);
}

async function rectOf(selector) {
  const rect = await page(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return null;
    node.scrollIntoView({ block: "nearest", inline: "nearest" });
    const box = node.getBoundingClientRect();
    return { x: box.left, y: box.top, width: box.width, height: box.height };
  `);
  if (!rect) throw new Error(`No element matches ${selector}`);
  return rect;
}

// Trusted input through the DevTools protocol: pointer capture and drag
// thresholds only behave with real events, and this path works while the
// window stays hidden.
const modifierBits = { alt: 1, control: 2, meta: 4, shift: 8 };
async function mouse(type, x, y, { modifiers = [], pressed = type !== "mouseMoved" } = {}) {
  await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", {
    type,
    x: Math.round(x),
    y: Math.round(y),
    button: pressed ? "left" : "none",
    buttons: type === "mouseReleased" || !pressed ? 0 : 1,
    clickCount: type === "mouseMoved" ? 0 : 1,
    modifiers: modifiers.reduce((bits, name) => bits | modifierBits[name], 0)
  });
  await sleep(30);
}

async function mouseClick(selector, { offsetX = 0.5, offsetY = 0.5, modifiers = [] } = {}) {
  const rect = await rectOf(selector);
  const x = rect.x + rect.width * offsetX;
  const y = rect.y + rect.height * offsetY;
  await mouse("mouseMoved", x, y, { modifiers });
  await mouse("mousePressed", x, y, { modifiers });
  await mouse("mouseReleased", x, y, { modifiers });
}

async function mouseDrag(selector, deltaX, deltaY, { offsetX = 0.5, offsetY = 0.5 } = {}) {
  const rect = await rectOf(selector);
  const x = rect.x + rect.width * offsetX;
  const y = rect.y + rect.height * offsetY;
  await mouse("mouseMoved", x, y);
  await mouse("mousePressed", x, y);
  for (let step = 1; step <= 6; step += 1) {
    await mouse("mouseMoved", x + (deltaX * step) / 6, y + (deltaY * step) / 6, { pressed: true });
  }
  await mouse("mouseReleased", x + deltaX, y + deltaY);
}

async function key(keyValue, { ctrl = false, shift = false, code = undefined } = {}) {
  await page(`
    document.activeElement?.blur?.();
    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: ${JSON.stringify(keyValue)},
      code: ${JSON.stringify(code ?? "")},
      ctrlKey: ${ctrl},
      shiftKey: ${shift},
      bubbles: true,
      cancelable: true
    }));
  `);
}

async function api(route, body) {
  const response = await fetch(`${server.url}${route}`, body === undefined ? undefined : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return response.json();
}

async function timeline() {
  return api("/api/timeline");
}

async function clips(predicate = () => true) {
  const current = await timeline();
  return current.tracks.flatMap((track, trackIndex) => track.clips.map((clip) => ({ ...clip, trackIndex, trackType: track.type }))).filter(predicate);
}

// The compact timeline omits mediaType on video clips.
const typeOf = (clip) => clip.mediaType ?? "video";
const allClips = (current) => current.tracks.flatMap((track) => track.clips);

// Clicking a clip that is already selected deselects it, so selection always
// starts from a clean slate.
async function selectClip(selector, options = {}) {
  await key("Escape");
  await mouseClick(selector, options);
  await waitFor(`document.querySelector(${JSON.stringify(selector + ".selected")})`, { label: `${selector} selected` });
  await settle();
}

async function waitForTimeline(predicate, label, timeout = 12000) {
  const started = Date.now();
  for (;;) {
    const current = await timeline();
    const value = predicate(current);
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for timeline: ${label}`);
    await sleep(80);
  }
}

const count = (selector) => page(`return document.querySelectorAll(${JSON.stringify(selector)}).length;`);
const text = (selector) => page(`return document.querySelector(${JSON.stringify(selector)})?.textContent ?? null;`);
// The editor saves through fetch and re-renders when the response arrives, so
// "no request in flight and no loader" is the moment the UI has caught up.
// Waiting for it also keeps two saves from overlapping.
async function settle() {
  await sleep(60);
  await waitFor(`window.__idleSince && performance.now() - window.__idleSince > 250 && document.getElementById("global-loader").hidden`, { timeout: 30000, label: "editor idle" });
}

const trackRequests = `
  window.__pending = 0;
  window.__idleSince = performance.now();
  const nativeFetch = window.fetch;
  window.fetch = async (...args) => {
    window.__pending += 1;
    window.__idleSince = 0;
    try {
      return await nativeFetch(...args);
    } finally {
      window.__pending -= 1;
      if (window.__pending === 0) window.__idleSince = performance.now();
    }
  };
`;

async function step(name, run) {
  const started = Date.now();
  const problemsBefore = problems.length;
  try {
    const observed = await run();
    await sleep(120);
    const fresh = problems.slice(problemsBefore);
    steps.push({ name, ok: fresh.length === 0, observed: observed ?? null, problems: fresh, ms: Date.now() - started });
  } catch (error) {
    steps.push({ name, ok: false, error: String(error?.message ?? error), problems: problems.slice(problemsBefore), ms: Date.now() - started });
  }
  const last = steps.at(-1);
  if (!last.ok && win) {
    // The editor reports its own failures in the activity log.
    last.activityLog = await page(`return document.getElementById("log")?.textContent.split(String.fromCharCode(10)).slice(0, 6).join(" / ") ?? "";`).catch(() => "");
    say(`     activity log: ${last.activityLog.slice(0, 600)}`);
    say(`     timeline: ${JSON.stringify(await timeline().then(fingerprint).catch(() => null)).slice(0, 2000)}`);
    say(`     selection: ${await text("#selection").catch(() => "")} | selected clips: ${await count("#timeline .clip.selected").catch(() => "?")}`);
  }
  say(`${last.ok ? "ok  " : "FAIL"} ${String(last.ms).padStart(6)}ms ${name}${last.error ? ` - ${last.error}` : ""}${last.problems.length ? ` - ${last.problems.join(" | ")}` : ""}`);
}

/** A structural fingerprint of the edit that ignores generated identifiers. */
function fingerprint(current) {
  return {
    fps: current.fps,
    width: current.width,
    height: current.height,
    totalFrames: current.totalFrames,
    tracks: current.tracks.map((track) => ({
      type: track.type,
      muted: Boolean(track.muted),
      hidden: Boolean(track.hidden),
      clips: track.clips.map((clip) => ({
        mediaType: typeOf(clip),
        start: clip.startFrame,
        duration: clip.durationFrames,
        trimStart: clip.trimStartFrame ?? 0,
        fadeIn: clip.fadeInFrames ?? 0,
        fadeOut: clip.fadeOutFrames ?? 0,
        opacity: clip.opacity ?? 1,
        text: clip.textContent,
        effects: (clip.effects ?? []).map((effect) => effect.type).sort(),
        linked: Boolean(clip.linkGroupId),
        transform: clip.transform ? Object.fromEntries(Object.entries(clip.transform).map(([name, value]) => [name, Math.round(value * 1000) / 1000])) : null
      }))
    }))
  };
}

async function createFixtures() {
  const require = createRequire(path.join(root, "package.json"));
  const ffmpeg = require("ffmpeg-static");
  const fixtures = path.join(sandbox, "fixtures");
  await fs.mkdir(fixtures, { recursive: true });
  const video = path.join(fixtures, "clip.mp4");
  const audio = path.join(fixtures, "tone.wav");
  await execFileAsync(ffmpeg, [
    "-y",
    "-f", "lavfi", "-i", "testsrc=size=160x90:rate=30:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video
  ]);
  await execFileAsync(ffmpeg, ["-y", "-f", "lavfi", "-i", "sine=frequency=660:duration=1", audio]);
  return { video, audio, fixtures };
}

async function run() {
  say(`smoke test against ${root}`);
  const fixtures = await createFixtures();
  say("fixtures ready");
  const { startMapleFlowUiServer } = await import(pathToFileURL(path.join(root, "dist", "src", "ui", "server.js")).href);
  server = await startMapleFlowUiServer({
    port: 0,
    mcp: false,
    defaultProjectPath: path.join(sandbox, "projects", "Smoke.mapleflow")
  });

  ipcMain.handle("choose-media-files", () => [fixtures.video, fixtures.audio]);
  ipcMain.handle("choose-project-open", () => path.join(sandbox, "projects", "Smoke.mapleflow"));
  ipcMain.handle("choose-project-save", () => path.join(sandbox, "projects", "SavedAs.mapleflow"));
  ipcMain.handle("choose-export-save", () => path.join(sandbox, "exports", "browsed.webm"));

  const browserSession = session.fromPartition("smoke");
  browserSession.webRequest.onCompleted((details) => {
    if (details.statusCode < 400) return;
    (isLocal(details.url) ? problems : warnings).push(`HTTP ${details.statusCode} ${details.method} ${details.url.replace(server.url, "")}`);
  });
  browserSession.webRequest.onErrorOccurred((details) => {
    // Media elements abort range requests when their source is swapped.
    if (details.error === "net::ERR_ABORTED") return;
    (isLocal(details.url) ? problems : warnings).push(`request failed ${details.error} ${details.url.replace(server.url, "")}`);
  });

  win = new BrowserWindow({
    show: false,
    width: 1600,
    height: 1000,
    webPreferences: {
      session: browserSession,
      preload: path.join(root, "dist", "src", "desktop", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });
  win.webContents.on("console-message", (event, level, message, line, sourceId) => {
    const details = typeof event?.message === "string" ? event : { level, message, lineNumber: line, sourceId };
    const severity = typeof details.level === "string" ? details.level : ["verbose", "info", "warning", "error"][details.level] ?? String(details.level);
    if (severity !== "error") return;
    problems.push(`console error: ${details.message} (${String(details.sourceId ?? "").replace(server.url, "")}:${details.lineNumber})`);
  });
  win.webContents.on("render-process-gone", (_event, details) => problems.push(`renderer gone: ${details.reason}`));
  win.webContents.on("preload-error", (_event, preloadPath, error) => problems.push(`preload error: ${error.message}`));
  win.webContents.debugger.attach("1.3");
  win.webContents.on("did-fail-load", (_event, code, description, url) => problems.push(`load failed: ${description} ${url}`));

  await step("initial load shows the project gate", async () => {
    await win.loadURL(server.url);
    await waitFor(`document.getElementById("global-loader").hidden && !document.getElementById("project-gate").hidden`, { label: "gate after first refresh" });
    // Dialogs would block a hidden window; destructive actions are confirmed.
    await page(`window.confirm = () => true; window.prompt = () => null;`);
    await page(trackRequests);
    return {
      title: await page(`return document.title;`),
      project: await text("#project-path"),
      continueLabel: await text("#gate-continue"),
      desktopBridge: await page(`return typeof window.mapleFlowDesktop?.chooseMediaFiles;`),
      lottie: await page(`return typeof window.lottie;`),
      stylesheets: await page(`return [...document.styleSheets].every((sheet) => sheet.cssRules.length > 0);`),
      panelFont: await page(`return getComputedStyle(document.body).fontFamily.length > 0;`)
    };
  });

  await step("create a project from the gate", async () => {
    await setValue("#gate-new-name", "Created");
    await click("#gate-create");
    await waitFor(`document.getElementById("project-gate").hidden && document.getElementById("project-path").textContent === "Created.mapleflow"`, { label: "created project open" });
    await settle();
    return { project: await text("#project-path"), tracks: (await timeline()).tracks.length };
  });

  await step("open an existing project from the gate", async () => {
    await click("#projects-home");
    await waitFor(`!document.getElementById("project-gate").hidden`);
    // Projects under the temp directory are deliberately kept out of the
    // recent list, so the existing project is opened through the file dialog.
    const recents = await text("#gate-recents");
    await click("#gate-browse-project");
    await waitFor(`document.getElementById("project-gate").hidden && document.getElementById("project-path").textContent === "Smoke.mapleflow"`, { label: "existing project open" });
    await settle();
    return { recents };
  });

  await step("import media through the desktop bridge", async () => {
    await click("#choose-files");
    await waitFor(`document.querySelectorAll("#media-list .media-item").length === 2`, { label: "two media items" });
    await settle();
    return page(`return [...document.querySelectorAll("#media-list .media-item")].map((node) => [node.querySelector("strong").textContent, node.querySelector(".media-badge").textContent]);`);
  });

  await step("import media through the file picker", async () => {
    await page(`
      const blob = await (await fetch("/assets/MapleFlowIcon.png")).blob();
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], "icon.png", { type: "image/png" }));
      const input = document.getElementById("file-picker");
      input.files = transfer.files;
      input.dispatchEvent(new Event("change"));
    `);
    await waitFor(`document.querySelectorAll("#media-list .media-item").length === 3`, { label: "three media items" });
    await settle();
    return page(`return [...document.querySelectorAll("#media-list .media-group-label, #media-list .media-item strong")].map((node) => node.textContent);`);
  });

  await step("add media to the timeline", async () => {
    await page(`[...document.querySelectorAll("#media-list .media-item")].find((node) => node.querySelector(".media-badge.video")).querySelector(".media-add").click();`);
    await waitFor(`document.querySelectorAll("#timeline .clip.video").length === 1`, { label: "video clip" });
    await page(`[...document.querySelectorAll("#media-list .media-item")].find((node) => node.querySelector(".media-badge.image")).click();`);
    await waitFor(`document.querySelector("#media-list .media-item.selected .media-badge.image")`, { label: "image selected" });
    await click("#add-selected");
    await waitFor(`document.querySelectorAll("#timeline .clip.image").length === 1`, { label: "image clip" });
    await page(`[...document.querySelectorAll("#media-list .media-item")].find((node) => node.querySelector(".media-badge.audio")).querySelector(".media-add").click();`);
    await waitFor(`document.querySelectorAll("#timeline .clip.audio").length === 1`, { label: "audio clip" });
    await settle();
    return {
      linkedAudio: await count("#timeline .clip.video.has-linked-audio"),
      rows: await page(`return [...document.querySelectorAll("#timeline .track")].map((row) => [row.dataset.trackType, row.querySelectorAll(".clip").length]);`),
      rulerTicks: (await count("#timeline .ruler-row *")) > 0,
      playheads: await count("#timeline .timeline-playhead")
    };
  });

  await step("select a clip and render the inspector", async () => {
    await selectClip("#timeline .clip.video", { offsetX: 0.3 });
    // The monitor draws the selection outline on its next render.
    await key("ArrowRight");
    await key("ArrowLeft");
    await waitFor(`document.querySelector("#preview .preview-layer.selected")`, { label: "selected preview layer" });
    return {
      selection: await text("#selection"),
      sections: await page(`return [...document.querySelectorAll("#inspector-content > .inspector-section")].filter((node) => !node.hidden).map((node) => node.id);`),
      activeSections: await page(`return [...document.querySelectorAll("#inspector-content > .inspector-section.inspector-section-active")].map((node) => node.id);`),
      tabs: await page(`return [...document.querySelectorAll("#inspector-tabs .inspector-tab")].map((node) => [node.textContent, node.hidden, node.classList.contains("active")]);`),
      start: await page(`return document.getElementById("clip-start").value;`),
      duration: await page(`return document.getElementById("clip-duration").value;`),
      transform: await page(`return ["clip-x", "clip-y", "clip-w", "clip-h", "clip-rotation"].map((id) => document.getElementById(id).value);`),
      previewLayers: await count("#preview .preview-layer"),
      handles: await count("#preview .preview-layer.selected .preview-transform-handle"),
      selectionCount: await text("#selection-count")
    };
  });

  await step("switch inspector tabs", async () => {
    const seen = [];
    for (const index of [2, 4, 0]) {
      await page(`document.querySelectorAll("#inspector-tabs .inspector-tab")[${index}].click();`);
      seen.push(await page(`return [...document.querySelectorAll("#inspector-content > .inspector-section")].filter((node) => !node.hidden && node.classList.contains("inspector-section-active")).map((node) => node.id);`));
    }
    return seen;
  });

  await step("edit clip properties from the inspector", async () => {
    await setValue("#clip-opacity-slider", 50, ["input"]);
    await waitForTimeline((current) => current.tracks.some((track) => track.clips.some((clip) => typeOf(clip) === "video" && clip.opacity === 0.5)), "opacity 0.5");
    await settle();
    // Releasing the slider persists once more, as a real drag does.
    await page(`document.getElementById("clip-opacity-slider").dispatchEvent(new Event("change", { bubbles: true }));`);
    await settle();
    await setValue("#effect-brightness", 20, ["input"]);
    await waitForTimeline((current) => current.tracks.some((track) => track.clips.some((clip) => (clip.effects ?? []).some((effect) => effect.type === "color"))) || JSON.stringify(current).includes("brightness"), "colour adjustment");
    await settle();
    await click("#apply-blur");
    await waitForTimeline((current) => current.tracks.some((track) => track.clips.some((clip) => (clip.effects ?? []).some((effect) => effect.type === "blur"))), "blur on");
    await settle();
    const blurLabel = await text("#apply-blur");
    await click("#apply-blur");
    await waitForTimeline((current) => !current.tracks.some((track) => track.clips.some((clip) => (clip.effects ?? []).some((effect) => effect.type === "blur"))), "blur off");
    await settle();
    await click("#reset-color");
    await settle();
    await setValue("#clip-volume", 80, ["input"]);
    await waitForTimeline((current) => current.tracks.some((track) => track.clips.some((clip) => clip.volume === 0.8)), "volume 0.8");
    await settle();
    return { blurLabel, opacityLabel: await text("#clip-opacity-value") };
  });

  await step("add and edit a text clip", async () => {
    await click("#add-text");
    await waitFor(`document.querySelectorAll("#timeline .clip.text").length === 1`, { label: "text clip" });
    await settle();
    await selectClip("#timeline .clip.text");
    await waitFor(`!document.getElementById("inspector-text").hidden`, { label: "text inspector visible" });
    await setValue("#clip-text", "Hello smoke", ["input"]);
    await waitForTimeline((current) => current.tracks.some((track) => track.clips.some((clip) => clip.textContent === "Hello smoke")), "text content saved");
    await settle();
    await setValue("#text-size", 64, ["input"]);
    await waitForTimeline((current) => current.tracks.some((track) => track.clips.some((clip) => clip.textContent === "Hello smoke" && clip.textStyle?.fontSize === 64)), "font size saved");
    await settle();
    // The monitor is smaller than the canvas: 64 canvas pixels must be drawn
    // at the monitor's scale, or the preview shows text larger than the export.
    const drawn = await page(`
      const stage = document.querySelector("#preview .preview-stage");
      const layer = stage.querySelector(".preview-text-layer");
      return { fontSize: parseFloat(getComputedStyle(layer).fontSize), stageWidth: stage.getBoundingClientRect().width };
    `);
    const expectedFontSize = 64 * drawn.stageWidth / (await timeline()).width;
    if (Math.abs(drawn.fontSize - expectedFontSize) > 0.75) {
      throw new Error(`preview text is ${drawn.fontSize}px on a ${drawn.stageWidth}px monitor, expected about ${expectedFontSize.toFixed(1)}px`);
    }
    await page(`document.querySelector('[data-text-align="left"]').click();`);
    await waitForTimeline((current) => current.tracks.some((track) => track.clips.some((clip) => clip.textStyle?.alignment === "left")), "alignment saved");
    await settle();
    return {
      title: await text("#timeline .clip.text .clip-title"),
      previewText: await text("#preview .preview-text-layer"),
      sections: await page(`return [...document.querySelectorAll("#inspector-content > .inspector-section")].filter((node) => !node.hidden).map((node) => node.id);`)
    };
  });

  await step("open every library panel", async () => {
    const seen = {};
    for (const tab of await page(`return [...document.querySelectorAll("[data-panel-tab]")].map((node) => node.dataset.panelTab);`)) {
      await click(`[data-panel-tab="${tab}"]`);
      await sleep(150);
      seen[tab] = await page(`return [...document.querySelectorAll("[data-panel-pane]")].filter((node) => !node.hidden).map((node) => node.dataset.panelPane);`);
    }
    await click(`[data-panel-tab="text"]`);
    seen.textCards = await page(`return [...document.querySelectorAll("#text-panel-list .text-panel-card strong")].map((node) => node.textContent);`);
    await click(`[data-panel-tab="transitions"]`);
    seen.transitionCards = await page(`return [...document.querySelectorAll("#transition-panel-list .transition-card strong")].map((node) => node.textContent);`);
    await click(`[data-panel-tab="sounds"]`);
    seen.soundStatus = await text("#sound-panel-status");
    seen.soundCards = await count("#sound-panel-grid .sound-card");
    await click(`[data-panel-tab="stickers"]`);
    seen.stickerCards = await page(`return [...document.querySelectorAll("#sticker-panel-grid .sticker-panel-card strong")].map((node) => node.textContent);`);
    return seen;
  });

  await step("add a text preset, a sound and a sticker", async () => {
    await click(`[data-panel-tab="text"]`);
    await page(`document.querySelector("#text-panel-list .text-panel-editorial button").click();`);
    await waitFor(`document.querySelectorAll("#timeline .clip.text").length === 2`, { label: "second text clip" });
    await settle();
    await click(`[data-panel-tab="sounds"]`);
    await setValue("#sound-search-input", "bell", ["input"]);
    const bellResults = await count("#sound-panel-grid .sound-card");
    await click("#sound-panel-grid .sound-card .sound-preview");
    await sleep(200);
    await click("#sound-panel-grid .sound-card .sound-add");
    await waitFor(`document.querySelectorAll("#timeline .clip.audio").length === 2`, { label: "sound clip" });
    await click("#sound-search-clear");
    await settle();
    await click(`[data-panel-tab="stickers"]`);
    await click("#sticker-panel-grid .sticker-panel-card .sticker-add");
    await waitFor(`document.querySelectorAll("#timeline .clip.lottie").length === 1`, { label: "sticker clip" });
    await waitFor(`document.querySelectorAll("#sticker-panel-grid .media-group-label").length === 2`, { label: "sticker listed under the project" });
    await settle();
    return { bellResults, soundsAfterClear: await count("#sound-panel-grid .sound-card"), stickerLayer: await count("#preview .preview-layer.lottie") };
  });

  await step("AI workspace, audio cleanup check and the speech model manager", async () => {
    await click(`[data-panel-tab="ai"]`);
    const statuses = {};
    for (const tab of ["generation", "cleanup", "captions"]) {
      await click(`[data-ai-workspace-tab="${tab}"]`);
      await sleep(250);
      statuses[tab] = await text("#ai-status");
    }
    await click(`[data-ai-workspace-tab="cleanup"]`);
    await click("#check-audio-cleanup");
    await sleep(1500);
    await settle();
    const cleanupReady = (await text("#audio-cleanup-status"))?.length > 0;
    await setValue("#generation-provider", "openai", ["change"]);
    await waitFor(`document.getElementById("generation-provider-badge").textContent === "Key vault"`, { label: "provider switched" });
    await setValue("#generation-provider", "gemini", ["change"]);
    await waitFor(`document.getElementById("generation-provider-badge").textContent === "Image ready"`, { label: "provider restored" });
    await click(`[data-ai-workspace-tab="captions"]`);
    await click("#manage-whisper-models");
    await waitFor(`!document.getElementById("whisper-model-modal").hidden`);
    const modelRows = await count("#whisper-model-list .whisper-model-row");
    const activeModel = await text("#whisper-active-name");
    await key("Escape");
    await waitFor(`document.getElementById("whisper-model-modal").hidden`, { label: "model manager closed by Escape" });
    await click("#manage-whisper-models");
    await click("#close-whisper-models");
    await waitFor(`document.getElementById("whisper-model-modal").hidden`, { label: "model manager closed by its button" });
    await click(`[data-panel-tab="media"]`);
    return { statuses, cleanupReady, modelRows: modelRows > 0, activeModel: Boolean(activeModel), generateDisabled: await page(`return document.getElementById("generate-image").disabled;`) };
  });

  await step("project format popover", async () => {
    await page(`document.querySelector(".project-format").open = true;`);
    await setValue("#format-preset", "1280x720", ["change"]);
    const preview = [await text("#format-preview-resolution"), await text("#format-preview-aspect"), await text("#format-preview-fps")];
    await click("#save-settings");
    await waitForTimeline((current) => current.width === 1280 && current.height === 720, "1280x720 saved");
    await settle();
    const closed = await page(`return !document.querySelector(".project-format").open;`);
    await page(`document.querySelector(".project-format").open = true;`);
    await setValue("#format-preset", "1920x1080", ["change"]);
    await click("#save-settings");
    await waitForTimeline((current) => current.width === 1920 && current.height === 1080, "1920x1080 restored");
    await settle();
    await click("#preview-grid-toggle");
    const gridOff = await text("#preview-grid-toggle");
    await click("#preview-grid-toggle");
    return { preview, closed, gridOff, gridOn: await text("#preview-grid-toggle") };
  });

  await step("split at the playhead and undo", async () => {
    await selectClip("#timeline .clip.video", { offsetX: 0.3 });
    await setValue("#current-frame", 20, ["change"]);
    await waitFor(`document.getElementById("frame-scrub").value === "20"`, { label: "playhead at frame 20" });
    const timecode = await text("#timecode");
    await click("#cut-selected");
    await waitFor(`document.querySelectorAll("#timeline .clip.video").length === 2`, { label: "video split in two" });
    await settle();
    const afterSplit = (await clips((clip) => typeOf(clip) === "video")).map((clip) => [clip.startFrame, clip.durationFrames]);
    const marks = await count("#timeline .transition-mark");
    await click("#undo");
    await waitFor(`document.querySelectorAll("#timeline .clip.video").length === 1`, { label: "split undone" });
    await settle();
    await selectClip("#timeline .clip.video", { offsetX: 0.3 });
    await key("c");
    await waitFor(`document.querySelectorAll("#timeline .clip.video").length === 2`, { label: "split with the C shortcut" });
    await settle();
    return { timecode, afterSplit, marks };
  });

  await step("apply and remove transitions at a cut", async () => {
    await click("#timeline .track.av-track .transition-mark");
    await waitFor(`document.querySelector("#timeline .transition-mark.selected") && !document.getElementById("inspector-transition").hidden`, { label: "cut selected" });
    await click(`[data-panel-tab="transitions"]`);
    const results = {};
    for (const preset of ["crossfade", "pip-right", "dip-black"]) {
      const present = await page(`
        const card = [...document.querySelectorAll("#transition-panel-list .transition-card")].find((node) => node.querySelector(".demo-${preset}"));
        if (!card) return false;
        card.querySelector(".transition-apply").click();
        return true;
      `);
      if (!present) { results[preset] = "missing"; continue; }
      await waitFor(`document.querySelector("#timeline .transition-mark.active")`, { label: `${preset} applied` });
      await settle();
      await sleep(900);
      results[preset] = {
        status: await text("#transition-status"),
        clips: (await clips()).length,
        removeLabel: await text("#transition-panel-list .transition-clear")
      };
      await click("#remove-transition");
      await waitFor(`!document.querySelector("#timeline .transition-mark.active")`, { label: `${preset} removed` });
      await settle();
    }
    await setValue("#transition-panel-duration", 8, ["input"]);
    results.durationLabel = await text("#transition-panel-duration-value");
    results.clipsAfter = (await clips()).length;
    await click(`[data-panel-tab="media"]`);
    return results;
  });

  await step("keyboard shortcuts", async () => {
    const seen = {};
    await key("Home");
    await waitFor(`document.getElementById("frame-scrub").value === "0"`);
    await key("ArrowRight");
    await key("ArrowRight", { shift: true });
    seen.afterArrows = await page(`return document.getElementById("frame-scrub").value;`);
    await key(" ", { code: "Space" });
    await waitFor(`document.getElementById("play").textContent === "Pause"`, { label: "playing" });
    await waitFor(`Number(document.getElementById("frame-scrub").value) > ${Number(seen.afterArrows) + 3}`, { label: "playhead advancing" });
    await key(" ", { code: "Space" });
    await waitFor(`document.getElementById("play").textContent === "Play"`, { label: "paused" });
    await key("a", { ctrl: true });
    seen.selectAll = await count("#timeline .clip.selected");
    seen.selectionCount = await text("#selection-count");
    await key("Escape");
    seen.afterEscape = await count("#timeline .clip.selected");
    await key("2");
    seen.trimMode = await page(`return document.querySelector("[data-trim-mode].active")?.dataset.trimMode;`);
    await key("1");
    const before = (await clips()).length;
    await selectClip("#timeline .clip.image");
    await key("d", { ctrl: true });
    await waitForTimeline((current) => allClips(current).length === before + 1, "duplicate");
    await settle();
    await key("z", { ctrl: true });
    await waitForTimeline((current) => allClips(current).length === before, "duplicate undone");
    await settle();
    await selectClip("#timeline .clip.text");
    await key("c", { ctrl: true });
    await setValue("#current-frame", 100, ["change"]);
    await key("v", { ctrl: true });
    await waitForTimeline((current) => allClips(current).length === before + 1, "paste");
    await settle();
    await key("z", { ctrl: true });
    await waitForTimeline((current) => allClips(current).length === before, "paste undone");
    await settle();
    await selectClip("#timeline .clip.image");
    await key("Delete");
    await waitFor(`document.querySelectorAll("#timeline .clip.image").length === 0`, { label: "clip deleted" });
    await settle();
    await key("z", { ctrl: true });
    await waitFor(`document.querySelectorAll("#timeline .clip.image").length === 1`, { label: "delete undone" });
    await settle();
    await key("Home");
    return seen;
  });

  await step("group, multi-select and the clip context menu", async () => {
    await key("Escape");
    await mouseClick("#timeline .clip.image");
    await mouseClick("#timeline .clip.text", { modifiers: ["control"] });
    await waitFor(`document.querySelectorAll("#timeline .clip.selected").length >= 2`, { label: "two clips selected" });
    await click("#group-selected");
    await waitFor(`document.querySelectorAll("#timeline .clip.grouped").length >= 2`, { label: "clips grouped" });
    await settle();
    const grouped = await count("#timeline .clip-group-badge");
    await key("g", { ctrl: true, shift: true });
    await waitFor(`document.querySelectorAll("#timeline .clip.grouped").length === 0`, { label: "clips ungrouped" });
    await settle();
    await click("#multi-select-toggle");
    const multiOn = await page(`return document.getElementById("multi-select-toggle").getAttribute("aria-pressed") ?? document.getElementById("multi-select-toggle").classList.contains("active");`);
    await click("#multi-select-toggle");
    await key("Escape");
    await page(`
      const clip = document.querySelector("#timeline .clip.image");
      const box = clip.getBoundingClientRect();
      clip.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 4, clientY: box.top + 4 }));
    `);
    await waitFor(`document.querySelector(".context-menu")?.style.display === "block"`, { label: "context menu open" });
    const items = await page(`return [...document.querySelectorAll(".context-menu .context-menu-item")].map((node) => node.textContent);`);
    await page(`document.body.click();`);
    const closed = await page(`return document.querySelector(".context-menu").style.display;`);
    return { grouped, multiOn, items, closed };
  });

  await step("drag and trim clips with the mouse", async () => {
    await key("Escape");
    const before = (await clips((clip) => typeOf(clip) === "image"))[0];
    await mouseDrag("#timeline .clip.image", 90, 0, { offsetX: 0.1 });
    const moved = await waitForTimeline((current) => {
      const clip = allClips(current).find((candidate) => typeOf(candidate) === "image");
      return clip && clip.startFrame !== before.startFrame ? clip : null;
    }, "image clip moved");
    await settle();
    await mouseDrag("#timeline .clip.image .clip-handle.right", -40, 0);
    const trimmed = await waitForTimeline((current) => {
      const clip = allClips(current).find((candidate) => typeOf(candidate) === "image");
      return clip && clip.durationFrames !== moved.durationFrames ? clip : null;
    }, "image clip trimmed");
    await settle();
    return {
      movedRight: moved.startFrame > before.startFrame,
      shorter: trimmed.durationFrames < moved.durationFrames
    };
  });

  await step("timeline zoom, snapping and trim modes", async () => {
    const seen = { initial: await text("#zoom-level") };
    await click("#zoom-in");
    seen.zoomIn = await text("#zoom-level");
    await click("#zoom-out");
    await click("#zoom-fit");
    seen.fit = await text("#zoom-level");
    await click("#snap-toggle");
    seen.snapOff = await text("#snap-toggle");
    await click("#snap-toggle");
    await click("#magnet-toggle");
    seen.magnetOff = await text("#magnet-toggle");
    await click("#magnet-toggle");
    await click(`[data-trim-mode="roll"]`);
    seen.trimMode = await page(`return document.querySelector("[data-trim-mode].active")?.dataset.trimMode;`);
    await click(`[data-trim-mode="normal"]`);
    await page(`document.getElementById("timeline").dispatchEvent(new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, bubbles: true, cancelable: true }));`);
    seen.wheel = await text("#zoom-level");
    await click("#zoom-fit");
    return seen;
  });

  await step("track controls", async () => {
    const before = (await timeline()).tracks.length;
    await click("#add-layer");
    await waitForTimeline((current) => current.tracks.length === before + 1, "layer added");
    await settle();
    await click(`#timeline .track [data-track-toggle="muted"]`);
    await waitForTimeline((current) => current.tracks[0].muted === true, "track muted");
    await settle();
    await click("#timeline .track .track-delete");
    await waitForTimeline((current) => current.tracks.length === before, "layer removed");
    await settle();
    return { rows: await count("#timeline .track") };
  });

  await step("preview transform, crop and blur mask", async () => {
    await key("Home");
    await selectClip("#timeline .clip.video", { offsetX: 0.3 });
    await key("ArrowRight");
    await key("ArrowLeft");
    await waitFor(`document.querySelector("#preview .preview-layer.video.selected")`, { label: "video layer selected" });
    const before = (await clips((clip) => typeOf(clip) === "video"))[0];
    await mouseDrag("#preview .preview-layer.video.selected", 40, 30, { offsetX: 0.3, offsetY: 0.3 });
    const dragged = await waitForTimeline((current) => {
      const clip = allClips(current).find((candidate) => candidate.id === before.id);
      return clip?.transform && JSON.stringify(clip.transform) !== JSON.stringify(before.transform) ? clip : null;
    }, "layer moved in the preview");
    await settle();
    await click(`#inspector-tabs [data-inspector-target="inspector-transform"]`);
    await click("#reset-transform");
    await settle();
    await sleep(300);
    await click("#preview-crop-toggle");
    const cropOn = await page(`return document.getElementById("preview-crop-toggle").getAttribute("aria-pressed");`);
    const cropHandles = await count("#preview .preview-transform-handle[class*='crop-']");
    await key("Escape");
    const cropOff = await page(`return document.getElementById("preview-crop-toggle").getAttribute("aria-pressed");`);
    await selectClip("#timeline .clip.video", { offsetX: 0.3 });
    await click("#manual-mask-blur");
    await waitFor(`!document.getElementById("mask-tools").hidden`, { label: "mask tools visible" });
    const maskLabel = await text("#manual-mask-blur");
    for (const [x, y] of [[0.3, 0.3], [0.7, 0.3], [0.5, 0.7]]) {
      await mouseClick("#preview .preview-stage", { offsetX: x, offsetY: y });
      await settle();
    }
    await waitFor(`String(document.getElementById("mask-point-count").value) === "3"`, { label: "three mask points" });
    await click("#undo-mask-point");
    await waitFor(`String(document.getElementById("mask-point-count").value) === "2"`, { label: "mask point undone" });
    await click("#manual-mask-blur");
    await waitFor(`document.getElementById("mask-tools").hidden`, { label: "mask tools hidden" });
    await settle();
    await sleep(400);
    return {
      moved: dragged.transform.centerX > (before.transform?.centerX ?? 0.5),
      cropOn,
      cropHandles,
      cropOff,
      maskLabel
    };
  });

  await step("export dialog", async () => {
    await click("#export-video");
    await waitFor(`!document.getElementById("export-modal").hidden`);
    const seen = { title: await text("#export-modal-title"), name: await page(`return document.getElementById("export-name").value;`) };
    await setValue("#export-format", "webm", ["change"]);
    seen.webmTitle = await text("#export-modal-title");
    seen.webmName = await page(`return document.getElementById("export-name").value;`);
    await click("#export-browse");
    await waitFor(`document.getElementById("export-name").value === "browsed.webm"`, { label: "browsed export path" });
    await setValue("#export-format", "mp4", ["change"]);
    seen.mp4Name = await page(`return document.getElementById("export-name").value;`);
    if (!skipExport) {
      await fs.mkdir(path.join(sandbox, "exports"), { recursive: true });
      await setValue("#export-folder", path.join(sandbox, "exports"), ["input"]);
      await setValue("#export-name", "smoke", ["input"]);
      await click("#export-start");
      await waitFor(`/^(Done|Export failed|Export cancelled)/.test(document.getElementById("export-status").textContent)`, { timeout: 180000, label: "export finished" });
      seen.status = (await text("#export-status")).slice(0, 4);
      seen.progress = await text("#export-progress-label");
      seen.bytes = (await fs.stat(path.join(sandbox, "exports", "smoke.mp4")).catch(() => ({ size: 0 }))).size > 1000;
      if (seen.status !== "Done" || !seen.bytes) throw new Error(`Export did not produce a file: ${await text("#export-status")}`);
      await settle();
    }
    await click("#export-cancel");
    seen.closed = await page(`return document.getElementById("export-modal").hidden;`);
    return seen;
  });

  await step("external edits refresh the editor", async () => {
    const before = await count("#timeline .clip.text");
    await api("/api/tools/add_texts", { entries: [{ startFrame: 0, durationFrames: 15, content: "External" }] });
    await waitFor(`document.querySelectorAll("#timeline .clip.text").length === ${before + 1}`, { timeout: 15000, label: "externally added text clip" });
    await settle();
    await click(`#inspector-tabs [data-inspector-target="inspector-log"]`);
    return { logged: await page(`return document.getElementById("log").textContent.includes("Project updated externally");`) };
  });

  const finalFingerprint = fingerprint(await timeline());

  await step("save as, refresh and delete the project", async () => {
    await click("#save-project-as");
    await waitFor(`document.getElementById("project-path").textContent === "SavedAs.mapleflow"`, { label: "saved as" });
    await settle();
    await click("#refresh");
    await sleep(300);
    await settle();
    await click("#delete-project");
    await waitFor(`!document.getElementById("project-gate").hidden && document.getElementById("project-path").textContent === "Untitled"`, { label: "project deleted" });
    await settle();
    await click("#gate-continue");
    return { gateHidden: await page(`return document.getElementById("project-gate").hidden;`), clips: await count("#timeline .clip") };
  });

  return finalFingerprint;
}

app.whenReady().then(async () => {
  let exitCode = 1;
  try {
    const finalFingerprint = await run();
    const failed = steps.filter((entry) => !entry.ok);
    const report = { root, steps, problems, warnings, timeline: finalFingerprint };
    if (reportPath) await fs.writeFile(reportPath, JSON.stringify(report, null, 2));
    for (const warning of warnings) say(`warn ${warning}`);
    say(`${steps.length - failed.length}/${steps.length} steps passed, ${problems.length} console/network problem(s)`);
    exitCode = failed.length === 0 && problems.length === 0 ? 0 : 1;
  } catch (error) {
    say(String(error?.stack ?? error));
  } finally {
    win?.destroy();
    await server?.close().catch(() => undefined);
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
    app.exit(exitCode);
  }
});
