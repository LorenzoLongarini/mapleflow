import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { projectConstants } from "../src/core/constants.js";
import { startMapleFlowUiServer } from "../src/ui/server.js";
import { ffmpegBinary } from "../src/media/binaries.js";

const execFileAsync = promisify(execFile);

test("static UI keeps every JavaScript-bound control present and uniquely addressable", async () => {
  const { html, script, styles, scriptFiles, styleFiles, linkedStyleFiles } = await readStaticUi();

  // Nothing bundles the front end: a module nobody imports or a stylesheet
  // nobody links would silently never load.
  assert.match(html, /<script type="module" src="\/js\/main\.js"><\/script>/);
  const importedModules = new Set([...script.matchAll(/from "\.\/([^"]+\.js)"/g)].map((match) => match[1]));
  assert.deepEqual(scriptFiles.filter((name) => name !== "main.js" && !importedModules.has(name)), []);
  assert.deepEqual([...linkedStyleFiles].sort(), styleFiles);

  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const duplicates = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
  assert.deepEqual(duplicates, []);

  const boundIds = [...script.matchAll(/\$\("([^"]+)"\)/g)].map((match) => match[1]);
  const missing = [...new Set(boundIds.filter((id) => !ids.includes(id)))];
  assert.deepEqual(missing, []);

  assert.match(html, /<title>MapleFlow<\/title>/);
  assert.match(html, /\/assets\/MapleFlowIcon\.png/);
  assert.match(script, /Untitled\.mapleflow/);
  assert.match(script, /name}\.mapleflow/);
  assert.match(script, /window\.mapleFlowDesktop/);
  assert.match(html, /data-panel-tab="ai">AI</);
  assert.match(html, /data-panel-pane="ai"/);
  assert.match(html, /id="ai-panel" class="ai-workspace"/);
  assert.match(html, /data-ai-workspace-tab="captions"/);
  assert.match(html, /data-ai-workspace-tab="generation"/);
  assert.match(html, /data-ai-workspace-tab="cleanup"/);
  assert.match(html, /class="panel-pane media-pane library-panel-pane"/);
  assert.match(html, /<details id="inspector-position" class="inspector-section" open>/);
  assert.match(html, /id="projects-home"/);
  assert.match(html, /id="delete-project"/);
  assert.match(html, /id="add-layer"/);
  assert.match(html, /id="group-selected"/);
  assert.match(html, /id="ungroup-selected"/);
  assert.match(html, /id="multi-select-toggle"/);
  assert.match(html, /id="selection-count"/);
  assert.match(html, /id="export-queue-open"/);
  assert.match(html, /id="export-queue-cancel"/);
  assert.match(html, /id="export-format"/);
  assert.match(html, /value="webm"/);
  assert.match(html, /id="clip-opacity-slider"/);
  assert.match(html, /id="reset-transform"/);
  assert.match(html, /id="gemini-key-state"/);
  assert.match(html, /id="verify-gemini-key"/);
  assert.match(html, /id="generation-provider"/);
  assert.match(html, /id="deepfilter-runtime-path"/);
  assert.match(html, /id="clean-selected-audio"/);
  assert.match(html, /id="audio-cleanup-progress"/);
  assert.match(html, /id="audio-cleanup-progress-track"[^>]+role="progressbar"/);
  assert.match(html, /id="test-whisper-endpoint"/);
  assert.match(html, /id="whisper-model-manager"/);
  assert.match(html, /id="whisper-model"/);
  assert.match(html, /id="whisper-model-modal"/);
  assert.match(html, /id="manage-whisper-models"/);
  assert.doesNotMatch(html, /id="transcription-engine"/);
  assert.match(html, /id="fit-image-frame"/);
  assert.match(html, /id="global-loader"/);
  assert.match(html, /id="global-loader-progress"/);
  assert.match(html, /id="global-loader-percent"/);
  assert.match(html, /\/assets\/maple-loader\.svg/);
  assert.match(script, /large-v3-turbo-q5_0/);
  assert.match(script, /previewTransformDrafts/);
  assert.match(html, /id="mask-blur-strength"/);
  assert.match(html, /id="inverse-mask-blur"[^>]+aria-pressed="false"/);
  assert.match(script, /manualInverted/);
  assert.match(script, /function toggleManualMaskInverseFromUi\(\)/);
  assert.match(html, /id="background-color"/);
  assert.match(script, /move_tracks/);
  assert.match(script, /type: "pip-right", name: "Full to Corner"/);
  assert.match(html, /data-template-type="pip-right"[^>]*>Full to Corner</);
  assert.match(script, /type: "corner-full", name: "Corner to Full"/);
  assert.match(html, /data-template-type="corner-full"[^>]*>Corner to Full</);
  assert.match(script, /function cinematicPairKeyframes/);
  assert.match(script, /function groupSelectedClipsFromUi/);
  assert.match(script, /function ungroupSelectedClipsFromUi/);
  assert.match(script, /function toggleSelectedClipGroupingFromUi/);
  assert.match(script, /function fitSelectedImageToFrame/);
  assert.match(script, /function withGlobalLoader/);
  assert.match(script, /function withAudioCleanupProgress/);
  assert.match(script, /function setAudioCleanupProgress/);
  assert.match(script, /Denoise started/);
  assert.match(script, /\/api\/audio-cleanup\/progress/);
  assert.match(script, /function clipRangeSelection/);
  assert.match(script, /function toggleMultiSelectMode/);
  assert.match(script, /event\.ctrlKey \|\| event\.metaKey/);
  assert.match(script, /generatedRole: "transition-overlay"/);
  assert.match(script, /moving-together/);
  assert.match(script, /generatedTransitionOverlayIdsAtCut/);
  assert.match(styles, /\.demo-pip-right \.demo-b/);
  assert.match(styles, /\.demo-corner-full \.demo-b/);
  assert.match(styles, /\.clip-group-badge/);
  assert.match(styles, /\.clip-selection-badge/);
  assert.match(styles, /\.selection-count/);
  assert.match(html, /id="gate-browse-project"/);
  assert.match(html, /id="preview-grid-toggle"[^>]+aria-pressed="true"/);
  assert.match(html, /id="format-preset"/);
  assert.match(html, /id="zoom-level"/);
  assert.match(html, /id="zoom-level"[^>]+hidden/);
  assert.match(html, /id="zoom-fit"/);
  assert.match(html, /data-panel-pane="text"/);
  assert.match(html, /data-panel-tab="sounds">Sounds</);
  assert.match(html, /id="sound-search-input"/);
  assert.match(html, /id="sound-panel-grid"/);
  assert.match(html, /class="sticker-import-box"/);
  assert.match(html, /class="sticker-import-row"/);
  assert.doesNotMatch(html, /sticker-url-details/);
  assert.doesNotMatch(html, /transition-preview-description/);
  assert.match(html, /id="transition-panel-duration" type="range"/);
  assert.match(html, /id="transition-preview-play"/);
  assert.doesNotMatch(html, /id="transition-update-duration"/);
  assert.match(html, /id="remove-transition" class="button-danger transition-remove-button"/);
  assert.match(html, /data-open-panel="transitions"/);
  assert.match(html, /id="inspector-tabs"[^>]+role="tablist"/);
  assert.match(html, /id="inspector-content"/);
  assert.match(html, /data-inspector-sections="inspector-position inspector-playback inspector-trim"/);
  assert.match(html, /data-inspector-sections="inspector-transform inspector-blur inspector-color"/);
  assert.doesNotMatch(html, /id="apply-clip"/);
  assert.doesNotMatch(html, /id="apply-color"/);
  for (const resetId of ["reset-position", "reset-text-style", "reset-playback", "reset-trim", "reset-blur", "reset-color"]) {
    assert.match(html, new RegExp(`id="${resetId}"`));
  }
  assert.match(html, /id="clip-opacity"[^>]+max="100"/);
  assert.match(html, /id="clip-volume"[^>]+max="800"/);
  assert.match(html, /id="copy-log"[^>]*>Copy log</);
  assert.match(html, /id="log" class="log" tabindex="0"/);
  assert.match(html, /id="choose-files" class="button-primary"/);
  assert.doesNotMatch(html, /id="import-path"/);
  assert.doesNotMatch(html, /id="gate-open-path"/);
  assert.match(script, /function initInspectorTabs\(\)/);
  assert.match(script, /function inspectorTabSectionIds\(tab\)/);
  assert.match(script, /left: \{ min: 280, preferredMax: 420 \}/);
  assert.match(script, /right: \{ min: 280, preferredMax: 380 \}/);
  assert.match(script, /const centerMinimum = 780/);
  assert.match(script, /function clampPanelWidth\(side, requested, otherWidth\)/);
  assert.match(script, /preview\.classList\.toggle\("grid-visible", state\.previewGridVisible\)/);
  assert.match(script, /function makeTemplateDraggable\(node, template\)/);
  assert.match(script, /function appendTargetForMedia\(mediaRef\)/);
  assert.match(script, /function fitPreviewStage\(stage\)/);
  assert.match(script, /function cancelActiveExport\(\)/);
  assert.match(script, /function insertVideoAtPlayhead\(mediaRef, options = \{\}\)/);
  assert.match(script, /track\.clips\.filter\(\(clip\) => !isLinkedSourceAudioClip\(clip\)\)/);
  assert.match(script, /function linkedAudioVisualHtml\(clip\)/);
  assert.match(script, /if \(!clip\) return null;/);
  assert.match(script, /function audibleTimelineAudioClipsAt\(frame\)/);
  assert.match(script, /function syncPreviewAudio\(frame\)/);
  assert.match(script, /moves: drag\.members\.filter\(\(member\) => member\.selected\)\.map/);
  assert.match(script, /return addMediaToTimeline\(mediaRef, playheadFrame, options\.trackIndex, \{ preferNewLayer: false \}\)/);
  assert.match(script, /function videoInsertionFrame\(trackIndex, playheadFrame\)/);
  assert.match(script, /function saveManualMaskPoints\(clipId, params, immediate = false\)/);
  assert.match(script, /function insertionVideoTrackIndex\(playheadFrame = state\.currentFrame\)/);
  assert.match(script, /function timelineZoomBounds\(root = \$\("timeline"\)\)/);
  assert.match(script, /function snapStartFrameResult\(startFrame, durationFrames, trackIndex, excludeClipId = null\)/);
  assert.match(script, /function snapTrimDeltaResult\(clip, edge, delta\)/);
  assert.match(script, /function showTimelineAlignmentGuide\(frame, label\)/);
  assert.match(script, /function activeTrackIndex\(expectedType\)/);
  assert.match(script, /function canReusePreviewLayer\(layer, nextClip, nextTrackIndex\)/);
  assert.match(script, /function armPreviewLayerReadiness\(layer\)/);
  assert.match(script, /function purgeOrphanPreviewMedia\(\)/);
  assert.match(script, /state\.previewStageSignature !== "timeline"/);
  assert.match(script, /function copyActivityLog\(\)/);
  assert.match(script, /\.slice\(0, 20000\)/);
  assert.match(script, /const live = requested\.filter\(\(id\) => Boolean\(findClip\(id\)\)\)/);
  assert.match(script, /linkedVisual\.track\?\.muted/);
  assert.match(script, /state\.playing && renderRealtimeTimelinePreview\(state\.currentFrame\)/);
  assert.doesNotMatch(script, /function synthesizeSoundWav\(sound\)/);
  assert.match(script, /151 real WAV assets/);
  assert.match(script, /\/assets\/sounds\/\$\{folder\}\/\$\{filename\}/);
  assert.match(script, /new Audio\(sound\.url\)/);
  assert.match(script, /name: "Button Click"/);
  assert.match(script, /name: "Hover Tick"/);
  assert.match(script, /name: "Switch Click"/);
  assert.doesNotMatch(script, /name: "UI (?:Click|Switch)"/);
  assert.doesNotMatch(script, /<span>Kenney \$\{escapeHtml\(sound\.source\)\} · CC0<\/span>/);
  assert.doesNotMatch(script, /<div class="meta">\$\{preset\.desc\}<\/div>/);
  assert.match(script, /type: "editorial", name: "Editorial"/);
  assert.match(script, /fontName: "Courier New"/);
  assert.match(script, /toggleOffOnClick/);
  assert.match(script, /function transitionDetailsAtCut\(cut\)/);
  assert.match(script, /activateInspectorSection\("inspector-transition"\)/);
  assert.match(script, /function updateSelectedTransitionDuration\(targetCut = null, requestedFrames = null\)/);
  assert.match(script, /dataset\.fadeLabel/);
  assert.match(script, /function filmstripTileLayout\(clip\)/);
  assert.match(script, /function nearestFilmstripFrame\(frames, targetSeconds\)/);
  assert.match(script, /function timelineViewportFrameRange\(marginViewports = 0\.5\)/);
  assert.match(script, /function mergeFilmstripFrames\(mediaRef, fresh\)/);
  assert.match(script, /function refreshTimelineFilmstrips\(\)/);
  assert.match(script, /function syncPreviewTransformHandles\(layer, clip, selected\)/);
  assert.match(script, /mode: "resize-left"/);
  assert.match(script, /mode: "resize-right"/);
  assert.match(script, /mode: "resize-top"/);
  assert.match(script, /mode: "resize-bottom"/);
  assert.match(script, /mode: "crop-left"/);
  assert.match(script, /mode: "crop-right"/);
  assert.match(script, /mode: "crop-top"/);
  assert.match(script, /mode: "crop-bottom"/);
  assert.match(script, /function startPreviewLayerCrop\(event, clip, layer, edge\)/);
  assert.match(script, /function commitPreviewCropEditing\(\)/);
  assert.match(script, /function cancelPreviewCropEditing\(\)/);
  assert.match(script, /function syncPreviewSelectionFrame\(layer, crop\)/);
  assert.match(script, /function previewVisibleTransformFrame\(transform, crop, stageRect\)/);
  assert.match(script, /function previewTransformFromVisibleFrame\(transform, crop, visibleFrame, stageRect\)/);
  assert.match(html, /id="preview-crop-toggle"/);
  assert.match(script, /mode: "rotate"/);
  assert.match(script, /function loadDetailedTimelineThumbnails\(\)/);
  assert.match(script, /function scheduleAdaptiveWaveforms\(\)/);
  assert.match(script, /waveformWidth: width/);
  assert.match(script, /const WAVEFORM_INITIAL_WIDTH = 6400/);
  assert.match(script, /includeWaveform: item\.type === "audio" \|\| Boolean\(item\.hasAudio\)/);
  assert.match(script, /function updateTimelineTrimPreview\(clip, edge, trackIndex, preview\)/);
  assert.match(script, /function captionEntriesFromTranscript\(segments, timelineOffsetSeconds, fps\)/);
  assert.match(script, /return addTranscriptMediaToTimeline\(media, startFrame, requestedTrackIndex\)/);
  assert.match(script, /if \(Number\.isFinite\(progress\.percent\)\) setAiProgress\("", "", progress\.percent\)/);
  assert.match(script, /function scheduleInspectorSave\(key, task, delay = 220\)/);
  assert.match(script, /function inspectorVolumeTargetIds\(\)/);
  assert.match(script, /window\.requestAnimationFrame\(tick\)/);
  assert.match(script, /function upcomingVisualClipsAt\(frame\)/);
  assert.match(script, /function upcomingTimelineAudioClipsAt\(frame\)/);
  assert.match(script, /function setPreviewAudioGain\(audio, volume\)/);
  assert.match(script, /const AudioContextClass = window\.AudioContext \?\? window\.webkitAudioContext/);
  assert.match(script, /gain\.setValueAtTime\(gain, context\.currentTime\)/);
  assert.match(script, /function revealTimelineClip\(clipId\)/);
  assert.match(script, /let refreshQueue = Promise\.resolve\(\)/);
  assert.match(script, /function snapPreviewMoveTransform\(transform, stageRect, disabled = false\)/);
  assert.match(script, /function snapPreviewResizeTransform\(transform, startTransform, mode, stageRect, disabled = false\)/);
  assert.match(script, /function prepareVideoPreviewProxies\(\)/);
  assert.match(script, /function initAiWorkspaceTabs\(\)/);
  assert.match(script, /attach_video_preview_proxy/);
  assert.match(script, /trackIndex,\s*replaceExisting: false/s);
  assert.match(script, /media\.type === "text" \? "text" : "video"/);
  assert.match(script, /preserveMedia: true/);
  assert.match(script, /function testWhisperEndpointFromUi\(\)/);
  assert.match(script, /state\.transcriptionPercent = clamp\(percent, 0, 100\)/);
  assert.match(styles, /\.inspector-content > \.inspector-section\.inspector-section-active:not\(\[hidden\]\)/);
  assert.match(
    styles,
    /\.inspector-content\s*\{[^}]*display:\s*grid[^}]*gap:\s*12px/s,
    "Inspector sections should keep uniform spacing even when hidden sections sit between them",
  );
  assert.match(styles, /\.preview\.grid-visible \.preview-grid-overlay/);
  assert.match(styles, /\.transition-mark\.drop-ready/);
  assert.match(styles, /\.preview-layer\.pending-media/);
  assert.match(styles, /\.timeline-alignment-guide/);
  assert.match(styles, /\.preview-transform-handle\.crop-left/);
  assert.match(styles, /\.preview-transform-handle\.crop-top/);
  assert.match(styles, /\.preview-transform-handle\.resize-left/);
  assert.match(styles, /\.preview-transform-handle\.resize-top/);
  assert.match(styles, /\.preview-crop-frame/);
  assert.match(styles, /\.preview-selection-frame/);
  assert.match(styles, /\.preview-layer\.selected\.cropped-selection/);
  assert.match(styles, /\.preview-transform-handle\.rotate::after/);
  assert.match(styles, /height:\s*clamp\(260px, 38vh, 420px\)/);
  assert.match(styles, /user-select:\s*text/);
  assert.match(styles, /\.inspector-tabs\s*\{[^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/s);
  assert.match(styles, /\.timeline-tools\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap/s);
  assert.match(styles, /\.timeline-tool-group\s*\{[^}]*display:\s*flex/s);
  assert.match(styles, /\.timeline-playhead\.ruler-playhead::before[^}]*maple-leaf-outline\.svg/s);
  assert.match(styles, /\.timeline-hover-playhead/);
  assert.match(script, /root\.querySelectorAll\("\.track-lane"\)/);
  assert.match(script, /committed\.style\.left = `\$\{state\.currentFrame \* state\.pxPerFrame\}px`/);
  assert.match(styles, /\.global-loader\s*\{/);
  assert.match(styles, /\.global-loader-progress-track/);
  assert.match(styles, /\.audio-cleanup-progress-spinner/);
  assert.match(styles, /@keyframes audio-cleanup-spin/);
  assert.match(styles, /\.preview-layer\.preview-preload/);
  assert.match(styles, /\.preview-alignment-guide\.vertical/);
  assert.match(styles, /\.preview-alignment-guide\.horizontal/);
  assert.match(styles, /\.ai-action-stack\s*\{[^}]*gap:\s*8px/s);
  assert.match(styles, /\.media-pane\s*\{[^}]*overflow:\s*hidden/s);
  assert.match(styles, /\.clip\.trimming/);
  assert.match(styles, /\.preview-generated-caption/);
  assert.match(styles, /\.sound-card/);
  assert.match(styles, /\.sound-panel-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/s);
  assert.match(styles, /\.sound-card-actions\s*\{[^}]*display:\s*flex/s);
  assert.match(styles, /\.text-panel-list\s*\{[^}]*repeat\(2, minmax\(0, 1fr\)\)/s);
  assert.match(styles, /\.clip\.audio \.fade-handle::after/);
  assert.match(styles, /\.clip\.audio\.selected/);
  assert.match(styles, /\.track\.av-track/);
  assert.match(styles, /\.ruler-row\s*\{[^}]*z-index:\s*40/s);
  assert.match(styles, /\.track\s*\{[^}]*isolation:\s*isolate[^}]*overflow:\s*clip/s);
  assert.match(styles, /\.av-audio-strip/);
  assert.match(styles, /\.clip\.has-linked-audio \.audio-fade-handle/);
  assert.match(styles, /\.av-audio-strip::before/);
  assert.match(styles, /\.caption-progress-track\.indeterminate/);
  assert.match(styles, /inset:\s*14px 6px 4px/);
  assert.doesNotMatch(styles, /\.preview\.grid-visible::after/);
  assert.match(
    styles,
    /grid-template-rows:\s*minmax\(260px, 48%\)\s+44px\s+auto\s+auto\s+minmax\(150px, 1fr\)/
  );
});

test("UI timeline expands saved caption groups into editable clips", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-captions-"));
  const projectPath = path.join(root, "Captions.mapleflow");
  const server = await startMapleFlowUiServer({ port: 0, defaultProjectPath: projectPath, mcp: false });
  try {
    const addedResponse = await fetch(`${server.url}/api/tools/add_captions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entries: [
          { startFrame: 0, durationFrames: 30, content: "First caption" },
          { startFrame: 30, durationFrames: 30, content: "Second caption" }
        ]
      })
    });
    assert.equal(addedResponse.ok, true);
    const added = await addedResponse.json() as { addedClipIds: string[] };
    const timeline = await (await fetch(`${server.url}/api/timeline`)).json() as {
      tracks: Array<{ type: string; clips: Array<{ id: string; textContent?: string }> }>;
    };
    assert.equal(timeline.tracks[0].type, "text");
    assert.deepEqual(timeline.tracks[0].clips.map((clip) => clip.id), added.addedClipIds);
    assert.deepEqual(timeline.tracks[0].clips.map((clip) => clip.textContent), ["First caption", "Second caption"]);
  } finally {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI server serves the animated MapleFlow loader as SVG", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-loader-"));
  const projectPath = path.join(root, "Loader.mapleflow");
  const server = await startMapleFlowUiServer({ port: 0, defaultProjectPath: projectPath, mcp: false });
  try {
    const response = await fetch(`${server.url}/assets/maple-loader.svg`);
    assert.equal(response.ok, true);
    assert.equal(response.headers.get("content-type"), "image/svg+xml");
    const loader = await response.text();
    assert.match(loader, /<animateTransform\b/);
    assert.match(loader, /stroke="url\(#leafGradient\)"/);
    assert.doesNotMatch(loader, /fill="url\(#leafGradient\)"\s*\n\s*fill-rule/);
  } finally {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI project lifecycle starts unsaved and creates immediately after deletion", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-lifecycle-"));
  const originalLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  const firstProject = path.join(root, "First.mapleflow");
  const secondProject = path.join(root, "Second.mapleflow");
  const server = await startMapleFlowUiServer({ port: 0, mcp: false });
  try {
    const initial = await fetch(`${server.url}/api/project`).then((response) => response.json()) as { projectPath?: string | null; canSave?: boolean };
    assert.equal(initial.projectPath, null);
    assert.equal(initial.canSave, false);
    await assert.rejects(fs.stat(path.join(root, "MapleFlow", "Untitled.mapleflow")));

    const created = await fetch(`${server.url}/api/project/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectPath: firstProject })
    }).then((response) => response.json()) as { projectPath?: string };
    assert.equal(created.projectPath, firstProject);

    const deleted = await fetch(`${server.url}/api/project/delete`, { method: "POST" })
      .then((response) => response.json()) as { deletionPending?: boolean; project?: { projectPath?: string | null; canSave?: boolean } };
    assert.equal(deleted.deletionPending, true);
    assert.equal(deleted.project?.projectPath, null);
    assert.equal(deleted.project?.canSave, false);

    const createdAgain = await fetch(`${server.url}/api/project/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectPath: secondProject })
    }).then((response) => response.json()) as { projectPath?: string };
    assert.equal(createdAgain.projectPath, secondProject);
  } finally {
    await server.close();
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI server creates a persistent default project so byte imports work", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-import-"));
  const projectPath = path.join(root, "DefaultUiProject.mapleflow");
  const imagePath = path.join(root, "drop.png");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=32x32:d=1",
      "-frames:v",
      "1",
      imagePath
    ]);
    const bytes = (await fs.readFile(imagePath)).toString("base64");
    const server = await startMapleFlowUiServer({ port: 0, defaultProjectPath: projectPath, mcp: false });
    try {
      const response = await fetch(`${server.url}/api/tools/import_media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Dropped Image",
          source: {
            bytes,
            mimeType: "image/png"
          }
        })
      });
      assert.equal(response.ok, true);
      const imported = await response.json() as { mediaRef: string };
      assert.equal(typeof imported.mediaRef, "string");
      assert.equal(await exists(path.join(projectPath, projectConstants.mediaDirectoryName)), true);

      const soundResponse = await fetch(`${server.url}/assets/sounds/kenney-interface/click_001.wav`);
      assert.equal(soundResponse.ok, true);
      assert.equal(soundResponse.headers.get("content-type"), "audio/wav");
      const soundBytes = Buffer.from(await soundResponse.arrayBuffer());
      assert.ok(soundBytes.byteLength > 44);

      const soundImportResponse = await fetch(`${server.url}/api/tools/import_media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "SFX · Click 1",
          source: { bytes: soundBytes.toString("base64"), mimeType: "audio/wav" }
        })
      });
      assert.equal(soundImportResponse.ok, true);

      const media = await (await fetch(`${server.url}/api/media`)).json() as { entries: Array<{ name: string; type: string }> };
      assert.equal(media.entries[0].name, "Dropped Image");
      assert.ok(media.entries.some((entry) => entry.name === "SFX · Click 1" && entry.type === "audio"));
    } finally {
      await server.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI server preserves animated WebP media and records its timing", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-webp-import-"));
  const projectPath = path.join(root, "AnimatedWebp.mapleflow");
  const webpPath = path.join(root, "animated.webp");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=48x32:rate=4:duration=1",
      "-c:v",
      "libwebp",
      "-loop",
      "0",
      webpPath
    ]);
    const original = await fs.readFile(webpPath);
    const server = await startMapleFlowUiServer({ port: 0, defaultProjectPath: projectPath, mcp: false });
    try {
      const response = await fetch(`${server.url}/api/tools/import_media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Animated WebP",
          source: { bytes: original.toString("base64"), mimeType: "image/webp" }
        })
      });
      assert.equal(response.ok, true);
      const imported = await response.json() as { mediaRef: string; type: string };
      assert.equal(imported.type, "image");

      const media = await (await fetch(`${server.url}/api/media`)).json() as {
        entries: Array<{
          id: string;
          animated?: boolean;
          animationFrameCount?: number;
          duration: number;
          sourceWidth?: number;
          sourceHeight?: number;
        }>;
      };
      const entry = media.entries.find((candidate) => candidate.id === imported.mediaRef);
      assert.equal(entry?.animated, true);
      assert.equal(entry?.animationFrameCount, 4);
      assert.equal(entry?.sourceWidth, 48);
      assert.equal(entry?.sourceHeight, 32);
      assert.ok((entry?.duration ?? 0) > 0.8 && (entry?.duration ?? 0) < 1.2);

      const raw = await fetch(`${server.url}/api/media/${encodeURIComponent(imported.mediaRef)}/raw`);
      assert.equal(raw.headers.get("content-type"), "image/webp");
      assert.deepEqual(Buffer.from(await raw.arrayBuffer()), original);

      const proxyResponse = await fetch(`${server.url}/api/tools/attach_lottie_proxy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaRef: imported.mediaRef })
      });
      assert.equal(proxyResponse.ok, true);
      const proxy = await proxyResponse.json() as { proxyRelativePath?: string; frameCount?: number };
      assert.match(proxy.proxyRelativePath ?? "", /\.mov$/);
      assert.ok((proxy.frameCount ?? 0) >= 4);

      const addResponse = await fetch(`${server.url}/api/tools/add_clips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entries: [{ mediaRef: imported.mediaRef, startFrame: 0, durationFrames: 30 }]
        })
      });
      assert.equal(addResponse.ok, true);
      const previewAt = async (frame: number): Promise<string | undefined> => {
        const previewResponse = await fetch(`${server.url}/api/tools/render_preview_frame`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ frame })
        });
        assert.equal(previewResponse.ok, true);
        const preview = await previewResponse.json() as { image?: { base64?: string } };
        return preview.image?.base64;
      };
      const firstFrame = await previewAt(1);
      const laterFrame = await previewAt(12);
      assert.equal(typeof firstFrame, "string");
      assert.equal(typeof laterFrame, "string");
      assert.notEqual(firstFrame, laterFrame);
    } finally {
      await server.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI server imports MP4 video by path and bytes", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-video-import-"));
  const projectPath = path.join(root, "VideoImport.mapleflow");
  const videoPath = path.join(root, "sample.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=96x64:rate=30:duration=1",
      "-pix_fmt",
      "yuv420p",
      videoPath
    ]);
    const server = await startMapleFlowUiServer({ port: 0, defaultProjectPath: projectPath, mcp: false });
    try {
      const pathResponse = await fetch(`${server.url}/api/tools/import_media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Path Video",
          source: { path: `\\"${videoPath}\\"` }
        })
      });
      assert.equal(pathResponse.ok, true);
      const pathImport = await pathResponse.json() as { mediaRef: string; type: string };
      assert.equal(pathImport.type, "video");

      const bytesResponse = await fetch(`${server.url}/api/tools/import_media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Bytes Video",
          source: {
            bytes: (await fs.readFile(videoPath)).toString("base64"),
            mimeType: "video/mp4"
          }
        })
      });
      assert.equal(bytesResponse.ok, true);
      const bytesImport = await bytesResponse.json() as { type: string };
      assert.equal(bytesImport.type, "video");

      const media = await (await fetch(`${server.url}/api/media`)).json() as { entries: Array<{ name: string; type: string }> };
      assert.deepEqual(media.entries.map((entry) => [entry.name, entry.type]), [
        ["Path Video", "video"],
        ["Bytes Video", "video"]
      ]);

      const rawRange = await fetch(`${server.url}/api/media/${pathImport.mediaRef}/raw`, {
        headers: { Range: "bytes=0-15" }
      });
      assert.equal(rawRange.status, 206);
      assert.equal(rawRange.headers.get("accept-ranges"), "bytes");
      assert.match(rawRange.headers.get("content-range") ?? "", /^bytes 0-15\/\d+$/);
      assert.equal((await rawRange.arrayBuffer()).byteLength, 16);

      const proxyResponse = await fetch(`${server.url}/api/tools/attach_video_preview_proxy`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaRef: pathImport.mediaRef })
      });
      assert.equal(proxyResponse.ok, true);
      const proxy = await proxyResponse.json() as { proxyRelativePath?: string };
      assert.match(proxy.proxyRelativePath ?? "", /preview-.*\.mp4$/);
      assert.equal(await exists(path.join(projectPath, proxy.proxyRelativePath ?? "missing")), true);
      const previewRange = await fetch(`${server.url}/api/media/${pathImport.mediaRef}/preview`, {
        headers: { Range: "bytes=0-15" }
      });
      assert.equal(previewRange.status, 206);
      assert.equal(previewRange.headers.get("content-type"), "video/mp4");
      assert.equal((await previewRange.arrayBuffer()).byteLength, 16);

      const inspectResponse = await fetch(`${server.url}/api/tools/inspect_media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaRef: pathImport.mediaRef, maxFrames: 4 })
      });
      assert.equal(inspectResponse.ok, true);
      const inspected = await inspectResponse.json() as { visual?: Array<{ base64?: string; mediaType?: string }> };
      assert.equal(inspected.visual?.length, 4);
      assert.equal(inspected.visual?.every((frame) => frame.mediaType === "image/jpeg" && typeof frame.base64 === "string"), true);

      const addClip = await fetch(`${server.url}/api/tools/add_clips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entries: [{ mediaRef: pathImport.mediaRef, startFrame: 0, durationFrames: 15 }]
        })
      });
      assert.equal(addClip.ok, true);

      const previewResponse = await fetch(`${server.url}/api/tools/render_preview_frame`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ frame: 0 })
      });
      assert.equal(previewResponse.ok, true);
      const preview = await previewResponse.json() as { image?: { base64?: string; mediaType?: string } };
      assert.equal(preview.image?.mediaType, "image/jpeg");
      assert.equal(typeof preview.image?.base64, "string");

      const timeline = await (await fetch(`${server.url}/api/timeline`)).json() as {
        tracks: Array<{ clips: Array<{
          id: string;
          effects?: Array<{ type: string }>;
          transform?: { centerX: number; centerY: number; width: number; height: number; rotation: number };
        }> }>;
      };
      const clipId = timeline.tracks[0].clips[0].id;
      const transformResponse = await fetch(`${server.url}/api/tools/set_clip_properties`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clipIds: [clipId],
          transform: { centerX: 0.3, centerY: 0.35, width: 0.5, height: 0.55, rotation: 12 }
        })
      });
      assert.equal(transformResponse.ok, true);
      const transformedTimeline = await (await fetch(`${server.url}/api/timeline`)).json() as typeof timeline;
      assert.deepEqual(transformedTimeline.tracks[0].clips[0].transform, {
        centerX: 0.3,
        centerY: 0.35,
        width: 0.5,
        height: 0.55,
        rotation: 12
      });
      const transformedPreviewResponse = await fetch(`${server.url}/api/tools/render_preview_frame`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ frame: 0 })
      });
      assert.equal(transformedPreviewResponse.ok, true);
      const transformedPreview = await transformedPreviewResponse.json() as { image?: { base64?: string } };
      assert.equal(typeof transformedPreview.image?.base64, "string");
      assert.notEqual(transformedPreview.image?.base64, preview.image?.base64);

      const effectResponse = await fetch(`${server.url}/api/tools/apply_effect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clipIds: [clipId], type: "blur", params: { radius: 8 } })
      });
      assert.equal(effectResponse.ok, true);
      const effectedTimeline = await (await fetch(`${server.url}/api/timeline`)).json() as typeof timeline;
      assert.equal(effectedTimeline.tracks[0].clips[0].effects?.some((effect) => effect.type === "blur"), true);

      const removeEffectResponse = await fetch(`${server.url}/api/tools/remove_effect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clipIds: [clipId], type: "blur" })
      });
      assert.equal(removeEffectResponse.ok, true);
      const cleanedTimeline = await (await fetch(`${server.url}/api/timeline`)).json() as typeof timeline;
      assert.equal(cleanedTimeline.tracks[0].clips[0].effects?.some((effect) => effect.type === "blur"), undefined);
    } finally {
      await server.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI server can save as, create, and reopen project packages at runtime", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-project-"));
  const defaultProject = path.join(root, "Default.mapleflow");
  const savedProject = path.join(root, "SavedProject.mapleflow");
  const newProject = path.join(root, "NewProject.mapleflow");
  try {
    const server = await startMapleFlowUiServer({ port: 0, defaultProjectPath: defaultProject, mcp: false });
    try {
      await fetch(`${server.url}/api/tools/set_project_settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fps: 24, width: 1280, height: 720 })
      });
      const saveAs = await fetch(`${server.url}/api/project/save_as`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectPath: savedProject })
      });
      assert.equal(saveAs.ok, true);
      assert.equal(await exists(path.join(savedProject, projectConstants.timelineFilename)), true);

      const create = await fetch(`${server.url}/api/project/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectPath: newProject })
      });
      assert.equal(create.ok, true);
      const blankTimeline = await (await fetch(`${server.url}/api/timeline`)).json() as { fps: number };
      assert.equal(blankTimeline.fps, 30);

      const open = await fetch(`${server.url}/api/project/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectPath: savedProject })
      });
      assert.equal(open.ok, true);
      const reopenedTimeline = await (await fetch(`${server.url}/api/timeline`)).json() as { fps: number; width: number; height: number };
      assert.deepEqual(
        [reopenedTimeline.fps, reopenedTimeline.width, reopenedTimeline.height],
        [24, 1280, 720]
      );
    } finally {
      await server.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI server supports same-track video placement, cutting, and track deletion", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-timeline-"));
  const projectPath = path.join(root, "TimelineUi.mapleflow");
  const firstPath = path.join(root, "first.mp4");
  const secondPath = path.join(root, "second.mp4");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "testsrc=size=96x64:rate=30:duration=1",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-shortest",
      firstPath
    ]);
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=30:duration=1",
      "-f", "lavfi", "-i", "sine=frequency=660:duration=1",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-shortest",
      secondPath
    ]);

    const server = await startMapleFlowUiServer({ port: 0, defaultProjectPath: projectPath, mcp: false });
    const post = async <T>(tool: string, body: Record<string, unknown>): Promise<T> => {
      const response = await fetch(`${server.url}/api/tools/${tool}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      assert.equal(response.ok, true);
      return await response.json() as T;
    };

    try {
      const first = await post<{ mediaRef: string }>("import_media", { source: { path: firstPath }, name: "First" });
      const second = await post<{ mediaRef: string }>("import_media", { source: { path: secondPath }, name: "Second" });

      await post("add_clips", { entries: [{ mediaRef: first.mediaRef, startFrame: 0, durationFrames: 15 }] });
      await post("add_clips", { entries: [{ mediaRef: second.mediaRef, startFrame: 15, durationFrames: 15 }] });
      type TimelinePayload = { backgroundColor?: string; tracks: Array<{ type: string; hidden?: boolean; muted?: boolean; syncLocked?: boolean; clips: Array<{ id?: string; mediaType?: string; startFrame: number; durationFrames: number; trimStartFrame?: number }> }> };
      let timeline = await (await fetch(`${server.url}/api/timeline`)).json() as TimelinePayload;
      assert.equal(timeline.tracks[0].type, "video");
      assert.deepEqual(timeline.tracks[0].clips.map((clip) => [clip.startFrame, clip.durationFrames]), [[0, 15], [15, 15]]);
      assert.deepEqual(timeline.tracks[0].clips.map((clip) => clip.trimStartFrame ?? 0), [0, 0]);
      const audioTrack = timeline.tracks.find((track) => track.type === "audio");
      assert.deepEqual(audioTrack?.clips.map((clip) => [clip.startFrame, clip.durationFrames, clip.trimStartFrame ?? 0]), [[0, 15, 0], [15, 15, 0]]);

      await post("add_tracks", { entries: [{ type: "video", index: 1 }] });
      timeline = await (await fetch(`${server.url}/api/timeline`)).json() as TimelinePayload;
      assert.deepEqual(timeline.tracks.map((track) => track.type), ["video", "video", "audio"]);

      await post("move_tracks", { fromTrack: 1, toTrack: 2 });
      timeline = await (await fetch(`${server.url}/api/timeline`)).json() as TimelinePayload;
      assert.deepEqual(timeline.tracks.map((track) => track.type), ["video", "audio", "video"]);
      await post("set_project_settings", { backgroundColor: "#316a9b" });
      timeline = await (await fetch(`${server.url}/api/timeline`)).json() as TimelinePayload;
      assert.equal(timeline.backgroundColor, "#316a9b");

      await post("set_track_properties", { trackIndex: 0, hidden: true, muted: true, syncLocked: false });
      timeline = await (await fetch(`${server.url}/api/timeline`)).json() as TimelinePayload;
      assert.equal(timeline.tracks[0].hidden, true);
      assert.equal(timeline.tracks[0].muted, true);
      assert.equal(timeline.tracks[0].syncLocked, false);
      await post("set_track_properties", { trackIndex: 0, hidden: false });

      await post("split_clips", { splits: [{ clipId: timeline.tracks[0].clips[0].id, atFrame: 8 }] });
      timeline = await (await fetch(`${server.url}/api/timeline`)).json() as TimelinePayload;
      assert.deepEqual(timeline.tracks[0].clips.map((clip) => [clip.startFrame, clip.durationFrames]), [[0, 8], [8, 7], [15, 15]]);

      await post("remove_tracks", { trackIndexes: [0] });
      timeline = await (await fetch(`${server.url}/api/timeline`)).json() as TimelinePayload;
      assert.equal(timeline.tracks.some((track) => track.type === "video" && track.clips.length > 0), false);
    } finally {
      await server.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI server imports broader FFmpeg video containers by path", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-codec-"));
  const projectPath = path.join(root, "CodecUi.mapleflow");
  const videoPath = path.join(root, "sample.mkv");
  try {
    await execFileAsync(ffmpegBinary(), [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=96x64:rate=24:duration=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      videoPath
    ]);

    const server = await startMapleFlowUiServer({ port: 0, defaultProjectPath: projectPath, mcp: false });
    try {
      const response = await fetch(`${server.url}/api/tools/import_media`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Matroska Video", source: { path: videoPath } })
      });
      assert.equal(response.ok, true);
      const imported = await response.json() as { mediaRef: string; type: string };
      assert.equal(imported.type, "video");

      const raw = await fetch(`${server.url}/api/media/${imported.mediaRef}/raw`, { headers: { Range: "bytes=0-3" } });
      assert.equal(raw.status, 206);
      assert.equal(raw.headers.get("content-type"), "video/x-matroska");

      await fetch(`${server.url}/api/tools/add_clips`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries: [{ mediaRef: imported.mediaRef, startFrame: 0, durationFrames: 12 }] })
      });
      const preview = await fetch(`${server.url}/api/tools/render_preview_frame`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ frame: 0 })
      });
      assert.equal(preview.ok, true);
      const rendered = await preview.json() as { image?: { mediaType?: string; base64?: string } };
      assert.equal(rendered.image?.mediaType, "image/jpeg");
      assert.equal(typeof rendered.image?.base64, "string");
    } finally {
      await server.close();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("UI server stores local app settings", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-ui-settings-"));
  const originalLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  try {
    const server = await startMapleFlowUiServer({
      port: 0,
      defaultProjectPath: path.join(root, "SettingsProject.mapleflow"),
      mcp: false
    });
    try {
      const initial = await (await fetch(`${server.url}/api/settings`)).json() as { whisperModel: string };
      assert.equal(initial.whisperModel, "large-v3-turbo-q5_0");

      const savedResponse = await fetch(`${server.url}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ whisperModel: "small" })
      });
      assert.equal(savedResponse.ok, true);
      const saved = await savedResponse.json() as { whisperModel: string };
      assert.equal(saved.whisperModel, "small");

      const settingsPath = path.join(root, "MapleFlow", "settings.json");
      assert.equal(JSON.parse(await fs.readFile(settingsPath, "utf8")).whisperModel, "small");
    } finally {
      await server.close();
    }
  } finally {
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    await fs.rm(root, { recursive: true, force: true });
  }
});

/**
 * The page, every script module and every stylesheet as text. Stylesheets are
 * concatenated in the order the page links them, because that is the order
 * the cascade sees.
 */
async function readStaticUi(): Promise<{
  html: string;
  script: string;
  styles: string;
  scriptFiles: string[];
  styleFiles: string[];
  linkedStyleFiles: string[];
}> {
  const staticRoot = path.resolve("src", "ui", "static");
  const html = await fs.readFile(path.join(staticRoot, "index.html"), "utf8");
  const scriptFiles = (await fs.readdir(path.join(staticRoot, "js"))).filter((name) => name.endsWith(".js")).sort();
  const styleFiles = (await fs.readdir(path.join(staticRoot, "css"))).filter((name) => name.endsWith(".css")).sort();
  const linkedStyleFiles = [...html.matchAll(/<link rel="stylesheet" href="\/css\/([^"]+)"/g)].map((match) => match[1]);
  const readAll = async (directory: string, names: string[]): Promise<string> =>
    (await Promise.all(names.map((name) => fs.readFile(path.join(staticRoot, directory, name), "utf8")))).join("\n");
  return {
    html,
    script: await readAll("js", scriptFiles),
    styles: await readAll("css", linkedStyleFiles),
    scriptFiles,
    styleFiles,
    linkedStyleFiles
  };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}
