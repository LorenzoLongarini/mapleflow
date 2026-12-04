import { tool } from "./api.js";
import { clipMediaType, findClip } from "./clips.js";
import { $, cssEscape, escapeHtml } from "./dom.js";
import { scheduleInspectorSave } from "./inspectorControls.js";
import { log } from "./log.js";
import { setCurrentFrame } from "./playback.js";
import { state } from "./state.js";
import { markNewTimelineClips } from "./timeline.js";
import { makeTemplateDraggable, safeTrackForMedia } from "./timelineInsert.js";
import { applyFontCss, canvasPx, displayFontName, hexFromRgba, rgbaUi } from "./util.js";

export function renderTextStyleControls(clip) {
  const style = textStyleUi(clip);
  const fontSelect = $("text-font");
  if (![...fontSelect.options].some((option) => option.value === style.fontName)) {
    const option = document.createElement("option");
    option.value = style.fontName;
    option.textContent = style.fontName;
    fontSelect.appendChild(option);
  }
  fontSelect.value = style.fontName;
  $("text-size").value = Math.round(style.fontSize);
  $("text-color").value = hexFromRgba(style.color);
  for (const button of document.querySelectorAll("[data-text-align]")) {
    button.classList.toggle("active", button.dataset.textAlign === style.alignment);
  }
}

export function textStyleUi(clip) {
  const style = clip.textStyle ?? {};
  const shadow = style.shadow ?? {};
  const background = style.background ?? {};
  const border = style.border ?? {};
  return {
    fontName: displayFontName(style.fontName),
    fontSize: Number(style.fontSize ?? 96),
    fontScale: Number(style.fontScale ?? 1),
    color: rgbaUi(style.color, { r: 1, g: 1, b: 1, a: 1 }),
    alignment: style.alignment ?? "center",
    shadow: {
      enabled: shadow.enabled ?? true,
      color: rgbaUi(shadow.color, { r: 0, g: 0, b: 0, a: 0.6 }),
      offsetX: Number(shadow.offsetX ?? 0),
      offsetY: Number(shadow.offsetY ?? -2),
      blur: Number(shadow.blur ?? 6)
    },
    background: {
      enabled: background.enabled ?? false,
      color: rgbaUi(background.color, { r: 0, g: 0, b: 0, a: 0.6 }),
      paddingX: Number(background.paddingX ?? 0),
      paddingY: Number(background.paddingY ?? 0),
      radius: Number(background.radius ?? 0)
    },
    border: {
      enabled: border.enabled ?? false,
      color: rgbaUi(border.color, { r: 0, g: 0, b: 0, a: 1 })
    }
  };
}

export async function addTextTemplateAt(type, startFrame, requestedTrackIndex) {
  const durationFrames = Math.max(1, Math.round((state.timeline?.fps ?? 30) * (type === "lower-third" ? 4 : 3)));
  const targetTrackIndex = await safeTrackForMedia({ type: "text" }, startFrame, durationFrames, requestedTrackIndex, true);
  const entry = textTemplateEntry(type, startFrame, durationFrames);
  if (targetTrackIndex !== undefined) entry.trackIndex = targetTrackIndex;
  const result = await tool("add_texts", { entries: [entry] });
  const addedId = result.addedClipIds?.[0];
  if (addedId) {
    state.selectedClip = addedId;
    state.selectedClips = new Set([addedId]);
    setCurrentFrame(startFrame);
    markNewTimelineClips([addedId]);
  }
}

function textTemplateEntry(type, startFrame, durationFrames) {
  const base = {
    startFrame,
    durationFrames,
    content: "Text",
    fontName: "Arial",
    fontSize: 72,
    color: "#FFFFFF",
    alignment: "center",
    transform: { centerX: 0.5, centerY: 0.5, width: 0.72, height: 0.18 }
  };
  if (type === "title") {
    return {
      ...base,
      content: "Title",
      fontName: "Arial Black",
      fontSize: 96,
      transform: { centerX: 0.5, centerY: 0.42, width: 0.78, height: 0.2 }
    };
  }
  if (type === "lower-third") {
    return {
      ...base,
      content: "Lower third",
      fontName: "Trebuchet MS",
      fontSize: 54,
      alignment: "left",
      transform: { centerX: 0.35, centerY: 0.76, width: 0.55, height: 0.14 }
    };
  }
  if (type === "caption") {
    return {
      ...base,
      content: "Caption",
      fontName: "Verdana",
      fontSize: 48,
      transform: { centerX: 0.5, centerY: 0.84, width: 0.72, height: 0.12 }
    };
  }
  if (type === "editorial") {
    return {
      ...base,
      content: "Story",
      fontName: "Georgia",
      fontSize: 76,
      transform: { centerX: 0.5, centerY: 0.46, width: 0.76, height: 0.2 }
    };
  }
  if (type === "minimal") {
    return {
      ...base,
      content: "Simple",
      fontName: "Segoe UI",
      fontSize: 58,
      transform: { centerX: 0.5, centerY: 0.5, width: 0.66, height: 0.15 }
    };
  }
  if (type === "mono") {
    return {
      ...base,
      content: "MONO",
      fontName: "Courier New",
      fontSize: 66,
      transform: { centerX: 0.5, centerY: 0.5, width: 0.68, height: 0.16 }
    };
  }
  return base;
}

async function applyTextStyleFromUi(props, clipId = state.selectedClip) {
  const clip = findClip(clipId);
  if (!clip || clipMediaType(clip) !== "text") return log("Select a text clip first.");
  const layer = $("preview").querySelector(`.preview-layer[data-clip-id="${cssEscape(clip.id)}"] .preview-text-layer`);
  if (layer) {
    if (props.fontName) applyFontCss(layer, props.fontName);
    if (props.fontSize) layer.style.fontSize = canvasPx(Math.max(6, Number(props.fontSize)));
    if (props.color) layer.style.color = props.color;
    if (props.alignment) {
      layer.style.textAlign = props.alignment;
      layer.style.justifyContent = props.alignment === "left" ? "flex-start" : props.alignment === "right" ? "flex-end" : "center";
    }
  }
  await tool("set_clip_properties", { clipIds: [clip.id], ...props });
}

const textPanelPresets = [
  { type: "title", name: "Bold title", sample: "TITLE" },
  { type: "editorial", name: "Editorial", sample: "Story" },
  { type: "minimal", name: "Minimal", sample: "Simple" },
  { type: "mono", name: "Mono", sample: "MONO" },
  { type: "lower-third", name: "Lower third", sample: "Name · Role" },
  { type: "caption", name: "Caption", sample: "Add a caption" }
];

export function renderTextPanel() {
  const list = $("text-panel-list");
  list.innerHTML = "";
  for (const preset of textPanelPresets) {
    const card = document.createElement("div");
    card.className = `text-panel-card text-panel-${preset.type}`;
    card.innerHTML = [
      `<div class="text-style-preview">${escapeHtml(preset.sample)}</div>`,
      `<div class="text-panel-card-info"><strong>${escapeHtml(preset.name)}</strong></div>`,
      `<button type="button" title="Add ${escapeHtml(preset.name)} at the playhead" aria-label="Add ${escapeHtml(preset.name)} at the playhead">+</button>`
    ].join("");
    card.querySelector("button").onclick = () => addTextTemplateAt(preset.type, state.currentFrame, undefined)
      .catch((error) => log(error.message));
    makeTemplateDraggable(card, { kind: "text", type: preset.type, name: preset.name });
    list.appendChild(card);
  }
}

let textContentTimer = null;

export function initTextControls() {
  $("add-text").onclick = () => addTextTemplateAt("text", state.currentFrame, undefined).catch((error) => log(error.message));

  $("clip-text").oninput = () => {
    const clip = findClip(state.selectedClip);
    if (!clip || clipMediaType(clip) !== "text") return;
    const content = $("clip-text").value;
    clip.textContent = content;
    const layer = $("preview").querySelector(`.preview-layer[data-clip-id="${cssEscape(clip.id)}"] .preview-text-layer`);
    if (layer) layer.textContent = content;
    const title = document.querySelector(`.clip[data-clip-id="${cssEscape(clip.id)}"] .clip-title`);
    if (title) title.textContent = content || "Text";
    if (textContentTimer) window.clearTimeout(textContentTimer);
    textContentTimer = window.setTimeout(() => {
      textContentTimer = null;
      tool("set_clip_properties", { clipIds: [clip.id], content }).catch((error) => log(error.message));
    }, 300);
  };
  $("text-font").onchange = () => applyTextStyleFromUi({ fontName: $("text-font").value }).catch((error) => log(error.message));
  $("text-size").oninput = () => {
    const clipId = state.selectedClip;
    const fontSize = Math.max(6, Number($("text-size").value) || 48);
    scheduleInspectorSave("text-size", () => applyTextStyleFromUi({ fontSize }, clipId), 220);
  };
  $("text-color").oninput = () => {
    const clipId = state.selectedClip;
    const color = $("text-color").value;
    scheduleInspectorSave("text-color", () => applyTextStyleFromUi({ color }, clipId), 180);
  };
  for (const button of document.querySelectorAll("[data-text-align]")) {
    button.addEventListener("click", () => applyTextStyleFromUi({ alignment: button.dataset.textAlign }).catch((error) => log(error.message)));
  }
}
