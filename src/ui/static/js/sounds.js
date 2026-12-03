import { api } from "./api.js";
import { $, escapeHtml } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { refresh } from "./refresh.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";
import { addMediaToTimeline, makeTemplateDraggable } from "./timelineInsert.js";
import { bytesToBase64 } from "./util.js";

// Searchable CC0 sound effects by Kenney (151 real WAV assets, no synthesis).
const kenneyInterfaceGroups = [
  ["back", [1, 2, 3, 4]], ["bong", [1]], ["click", [1, 2, 3, 4, 5]],
  ["close", [1, 2, 3, 4]], ["confirmation", [1, 2, 3, 4]], ["drop", [1, 2, 3, 4]],
  ["error", [1, 2, 3, 4, 5, 6, 7, 8]], ["glass", [1, 2, 3, 4, 5, 6]],
  ["glitch", [1, 2, 3, 4]], ["maximize", [1, 2, 3, 4, 5, 6, 7, 8, 9]],
  ["minimize", [1, 2, 3, 4, 5, 6, 7, 8, 9]], ["open", [1, 2, 3, 4]],
  ["pluck", [1, 2]], ["question", [1, 2, 3, 4]], ["scratch", [1, 2, 3, 4, 5]],
  ["scroll", [1, 2, 3, 4, 5]], ["select", [1, 2, 3, 4, 5, 6, 7, 8]],
  ["switch", [1, 2, 3, 4, 5, 6, 7]], ["tick", [1, 2, 4]], ["toggle", [1, 2, 3, 4]]
];

const kenneySoundMeta = {
  back: { name: "Back", icon: "↩", tags: "back return indietro interface ui" },
  bong: { name: "Bell / Bong", icon: "♢", tags: "bell bong campanella ring notification chime alert" },
  click: { name: "Click", icon: "⌁", tags: "click mouse cursor button tap interface ui" },
  close: { name: "Close", icon: "×", tags: "close dismiss exit interface ui" },
  confirmation: { name: "Confirmation", icon: "✓", tags: "confirmation success done positive notification interface ui" },
  drop: { name: "Drop", icon: "↓", tags: "drop place insert interface ui" },
  error: { name: "Error", icon: "!", tags: "error warning fail negative alert interface ui" },
  glass: { name: "Glass", icon: "◇", tags: "glass crystal chime notification interface ui" },
  glitch: { name: "Glitch", icon: "⌁", tags: "glitch digital error distortion interface ui" },
  maximize: { name: "Maximize", icon: "□", tags: "maximize expand open interface ui" },
  minimize: { name: "Minimize", icon: "−", tags: "minimize collapse close interface ui" },
  open: { name: "Open", icon: "+", tags: "open reveal interface ui" },
  pluck: { name: "Pluck", icon: "♪", tags: "pluck musical notification chime interface ui" },
  question: { name: "Question", icon: "?", tags: "question prompt notification interface ui" },
  scratch: { name: "Scratch", icon: "≋", tags: "scratch swipe texture interface ui" },
  scroll: { name: "Scroll", icon: "↕", tags: "scroll mouse wheel interface ui" },
  select: { name: "Select", icon: "●", tags: "select choose click cursor interface ui" },
  switch: { name: "Switch", icon: "⇆", tags: "switch toggle button interface ui" },
  tick: { name: "Tick", icon: "·", tags: "tick clock click soft interface ui" },
  toggle: { name: "Toggle", icon: "◉", tags: "toggle switch button interface ui" }
};

function kenneySound(pack, prefix, index, meta, total) {
  const suffix = pack === "interface" ? String(index).padStart(3, "0") : String(index);
  const filename = pack === "interface" ? `${prefix}_${suffix}.wav` : `${prefix}${suffix}.wav`;
  const folder = pack === "interface" ? "kenney-interface" : "kenney-ui-audio";
  return {
    id: `kenney-${pack}-${prefix}-${suffix}`,
    name: `${meta.name}${total > 1 ? ` ${index}` : ""}`,
    icon: meta.icon,
    tags: `${meta.tags} kenney cc0 free real sound`,
    url: `/assets/sounds/${folder}/${filename}`,
    source: pack === "interface" ? "Interface Sounds" : "UI Audio"
  };
}

const bundledSounds = [
  ...kenneyInterfaceGroups.flatMap(([prefix, indexes]) => {
    const meta = kenneySoundMeta[prefix];
    return indexes.map((index) => kenneySound("interface", prefix, index, meta, indexes.length));
  }),
  ...[
    ["click", [1, 2, 3, 4, 5], { name: "Button Click", icon: "⌁", tags: "click button tap interface ui" }],
    ["mouseclick", [1], { name: "Mouse Click", icon: "⌁", tags: "mouse click cursor computer interface ui" }],
    ["mouserelease", [1], { name: "Mouse Release", icon: "⌁", tags: "mouse release cursor computer interface ui" }],
    ["rollover", [1, 2, 3, 4, 5, 6], { name: "Hover Tick", icon: "↝", tags: "rollover hover tick swipe interface ui" }],
    ["switch", Array.from({ length: 38 }, (_, index) => index + 1), { name: "Switch Click", icon: "⇆", tags: "switch click toggle button interface ui" }]
  ].flatMap(([prefix, indexes, meta]) => indexes.map((index) => kenneySound("ui", prefix, index, meta, indexes.length)))
];

function soundEffectById(id) {
  return bundledSounds.find((sound) => sound.id === id) ?? null;
}

export function renderSoundPanel() {
  const grid = $("sound-panel-grid");
  if (!grid) return;
  const query = $("sound-search-input").value.trim().toLowerCase();
  const words = query.split(/\s+/).filter(Boolean);
  const results = bundledSounds.filter((sound) => {
    const haystack = `${sound.name} ${sound.tags}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
  $("sound-panel-status").textContent = `${results.length} of ${bundledSounds.length} CC0 sound effect${results.length === 1 ? "" : "s"}${query ? ` for “${query}”` : ""}`;
  grid.innerHTML = "";
  if (results.length === 0) {
    grid.innerHTML = `<div class="meta">No sounds found. Try click, bell, notification, error, or switch.</div>`;
    return;
  }
  for (const sound of results) {
    const card = document.createElement("div");
    card.className = "sound-card";
    card.title = `Drag ${sound.name} onto an audio track`;
    card.innerHTML = [
      `<span class="sound-card-icon">${escapeHtml(sound.icon)}</span>`,
      `<span class="sound-card-copy"><strong>${escapeHtml(sound.name)}</strong></span>`,
      `<span class="sound-card-actions"><button class="sound-preview" type="button" title="Preview ${escapeHtml(sound.name)}" aria-label="Preview ${escapeHtml(sound.name)}">▶</button><button class="sound-add" type="button" title="Add at the playhead" aria-label="Add ${escapeHtml(sound.name)} at the playhead">+</button></span>`
    ].join("");
    card.querySelector(".sound-preview").onclick = (event) => {
      event.stopPropagation();
      previewSoundEffect(sound, card);
    };
    card.querySelector(".sound-add").onclick = (event) => {
      event.stopPropagation();
      addSoundEffectAt(sound.id, state.currentFrame)
        .then(() => log(`Sound “${sound.name}” added at the playhead.`))
        .catch((error) => log(error.message));
    };
    makeTemplateDraggable(card, { kind: "sound", type: sound.id, name: sound.name });
    grid.appendChild(card);
  }
}

function previewSoundEffect(sound, card) {
  if (state.soundPreviewAudio) {
    try { state.soundPreviewAudio.pause(); } catch { /* Ignore stale audio. */ }
  }
  document.querySelectorAll(".sound-card.playing").forEach((node) => node.classList.remove("playing"));
  const audio = new Audio(sound.url);
  state.soundPreviewAudio = audio;
  card.classList.add("playing");
  const finish = () => {
    card.classList.remove("playing");
    if (state.soundPreviewAudio === audio) state.soundPreviewAudio = null;
  };
  audio.onended = finish;
  audio.onerror = finish;
  audio.play().catch(finish);
}

export async function addSoundEffectAt(soundId, frame, requestedTrackIndex) {
  const sound = soundEffectById(soundId);
  if (!sound) throw new Error(`Unknown sound effect: ${soundId}`);
  const mediaName = `SFX · ${sound.name}`;
  let mediaRef = state.media?.entries?.find((item) => item.type === "audio" && item.name === mediaName)?.id;
  if (!mediaRef) {
    const response = await fetch(sound.url);
    if (!response.ok) throw new Error(`Unable to load ${sound.name} (HTTP ${response.status}).`);
    const bytes = bytesToBase64(new Uint8Array(await response.arrayBuffer()));
    const imported = await api("/api/tools/import_media", {
      method: "POST",
      body: JSON.stringify({ name: mediaName, source: { bytes, mimeType: "audio/wav" } })
    });
    mediaRef = imported.mediaRef;
    await refresh();
  }
  const requested = Number.isInteger(requestedTrackIndex) && state.timeline?.tracks?.[requestedTrackIndex]?.type === "audio"
    ? requestedTrackIndex
    : undefined;
  const addedIds = await addMediaToTimeline(mediaRef, Math.max(0, Math.round(frame)), requested);
  if (addedIds.length) {
    state.selectedClip = addedIds[0];
    state.selectedClips = new Set(addedIds);
    renderTimeline();
    renderSelection();
  }
  return addedIds;
}

export function initSoundPanel() {
  $("sound-search-input").addEventListener("input", renderSoundPanel);
  $("sound-search-clear").onclick = () => {
    $("sound-search-input").value = "";
    renderSoundPanel();
    $("sound-search-input").focus();
  };
}
