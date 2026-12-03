import { api } from "./api.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { renderMedia } from "./mediaLibrary.js";
import { refreshPanels } from "./panels.js";
import { renderTransport } from "./playback.js";
import { schedulePreviewFrame } from "./preview.js";
import { renderProject } from "./project.js";
import { scheduleVideoPreviewProxyPreparation } from "./proxies.js";
import { renderSettings } from "./settings.js";
import { state } from "./state.js";
import { loadThumbnailsLazy } from "./thumbnails.js";
import { renderTimeline } from "./timeline.js";

let refreshQueue = Promise.resolve();

export function refresh() {
  const pending = refreshQueue.catch(() => {}).then(refreshNow);
  refreshQueue = pending.catch(() => {});
  return pending;
}

async function refreshNow() {
  const [timeline, media, project, recovery, settings, whisperModels] = await Promise.all([
    api("/api/timeline"),
    api("/api/media"),
    api("/api/project"),
    api("/api/project/recovery"),
    api("/api/settings"),
    api("/api/whisper/models").then((result) => result.models ?? []).catch(() => [])
  ]);
  const generationProvider = settings?.generationProvider ?? "gemini";
  const generationSecret = await api(`/api/secrets/generation/${generationProvider}`).catch(() => ({}));
  // Apply one coherent snapshot. In particular, an older polling refresh must
  // never finish after a mutation refresh and hide clips that were just added.
  state.timeline = timeline;
  state.media = media;
  state.project = project;
  state.recovery = recovery;
  state.settings = settings;
  state.generationProviders = { ...state.generationProviders, [generationProvider]: generationSecret };
  state.secrets = generationSecret;
  state.whisperModels = whisperModels;
  if (state.activeTrackId && !state.timeline.tracks.some((track) => track.id === state.activeTrackId)) {
    state.activeTrackId = null;
  }
  const maxFrame = Math.max(0, state.timeline.totalFrames - 1);
  state.currentFrame = Math.min(state.currentFrame, maxFrame);
  renderProject();
  renderSettings();
  renderMedia();
  renderTransport();
  renderTimeline();
  renderSelection();
  refreshPanels();
  schedulePreviewFrame(state.currentFrame, true);
  loadThumbnailsLazy().catch((error) => log(error.message));
  scheduleVideoPreviewProxyPreparation();
}
