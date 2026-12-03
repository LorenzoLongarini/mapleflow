import { api, tool } from "./api.js";
import { $, cssEscape } from "./dom.js";
import { renderSelection } from "./inspector.js";
import { log } from "./log.js";
import { renderMedia } from "./mediaLibrary.js";
import { refresh } from "./refresh.js";
import { renderSettings, saveAppSettingsFromUi } from "./settings.js";
import { state } from "./state.js";
import { renderTimeline } from "./timeline.js";

const generationProviderUi = {
  gemini: {
    name: "Google Gemini",
    keyLabel: "Gemini API key",
    description: "Gemini generates images in this build. Its key is used only for cloud image generation.",
    supportsImageGeneration: true,
    supportsVideoGeneration: false
  },
  openai: {
    name: "OpenAI Images",
    keyLabel: "OpenAI API key",
    description: "Store an OpenAI Images key securely now. Its image adapter is reserved for a forthcoming update.",
    supportsImageGeneration: false,
    supportsVideoGeneration: false
  },
  replicate: {
    name: "Replicate",
    keyLabel: "Replicate API token",
    description: "Store a Replicate token for future image and video model choices. No request is sent until its adapter is enabled.",
    supportsImageGeneration: false,
    supportsVideoGeneration: false
  },
  stability: {
    name: "Stability AI",
    keyLabel: "Stability API key",
    description: "Store a Stability AI key securely. Its generation adapter is reserved for a forthcoming update.",
    supportsImageGeneration: false,
    supportsVideoGeneration: false
  }
};

export function activeGenerationProvider() {
  const requested = state.settings?.generationProvider;
  return generationProviderUi[requested] ? requested : "gemini";
}

export function activeGenerationSecrets() {
  const provider = activeGenerationProvider();
  return state.generationProviders?.[provider] ?? {};
}

export function renderGenerationProviderSettings() {
  const provider = activeGenerationProvider();
  const info = generationProviderUi[provider];
  const providerState = activeGenerationSecrets();
  state.secrets = providerState;
  const configured = Boolean(providerState.configured || providerState.envConfigured);
  const verification = state.generationKeyVerification?.[provider] ?? providerState.verification;
  const select = $("generation-provider");
  if (select && select.value !== provider) select.value = provider;
  $("generation-provider-badge").textContent = info.supportsImageGeneration ? "Image ready" : "Key vault";
  $("generation-provider-description").textContent = info.description;
  $("gemini-key").placeholder = providerState.envConfigured
    ? `From ${providerState.environmentVariable ?? "environment"}`
    : providerState.configured
      ? `${info.keyLabel} saved`
      : `Paste ${info.keyLabel}`;
  $("save-gemini-key").textContent = providerState.configured ? "Replace" : "Save";
  $("verify-gemini-key").hidden = !providerState.supportsVerification;
  $("verify-gemini-key").disabled = !configured || !providerState.supportsVerification;
  $("delete-gemini-key").hidden = !providerState.configured;
  const keyState = $("gemini-key-state");
  keyState.className = "ai-key-state";
  if (providerState.envConfigured) {
    keyState.textContent = verification === "valid"
      ? `${info.name} key comes from the environment and is verified.`
      : `${info.name} key comes from the environment. It cannot be removed here.`;
  } else if (providerState.configured) {
    const hint = providerState.keyHint ? ` (${providerState.keyHint})` : "";
    keyState.textContent = verification === "valid"
      ? `Saved securely${hint} · verified.`
      : verification === "invalid"
        ? `${providerState.verificationMessage ?? "This saved key could not be verified."} Replace it or test again.`
        : providerState.supportsVerification
          ? `Saved securely${hint}. Test the key whenever you need to.`
          : `Saved securely${hint}. This provider will validate the key when its adapter is enabled.`;
  } else {
    keyState.textContent = `No ${info.name} key saved.`;
  }
  if (verification === "valid") keyState.classList.add("ok");
  if (verification === "invalid" || verification === "missing") keyState.classList.add("error");
  if (!configured && !providerState.supportsImageGeneration) keyState.classList.add("warn");

  $("image-generation-hint").textContent = info.supportsImageGeneration
    ? "Generated images are added directly to project media."
    : `${info.name} is ready for secure key storage; select Gemini to generate images in this build.`;
  $("generate-image").disabled = Boolean(state.aiBusy) || !configured || !info.supportsImageGeneration;
  $("generate-image").title = info.supportsImageGeneration
    ? "Generate an image from the prompt and add it to the media library"
    : `${info.name} image generation is not enabled in this build yet.`;
}

async function saveGeminiKeyFromUi() {
  const apiKey = $("gemini-key").value.trim();
  const provider = activeGenerationProvider();
  if (!apiKey) return log(`Enter a ${generationProviderUi[provider].keyLabel} first.`);
  const saved = await api(`/api/secrets/generation/${provider}`, {
    method: "POST",
    body: JSON.stringify({ apiKey })
  });
  state.generationProviders = { ...state.generationProviders, [provider]: saved };
  state.generationKeyVerification[provider] = saved.verification ?? null;
  $("gemini-key").value = "";
  renderSettings();
  log(saved.verification === "valid" ? `${generationProviderUi[provider].name} key saved and verified.` : `${generationProviderUi[provider].name} key saved securely.`);
}

async function verifyGeminiKeyFromUi() {
  const provider = activeGenerationProvider();
  const button = $("verify-gemini-key");
  button.disabled = true;
  const original = button.textContent;
  button.textContent = "Testing…";
  try {
    const checked = await api(`/api/secrets/generation/${provider}`, { method: "POST", body: JSON.stringify({ verify: true }) });
    state.generationProviders = { ...state.generationProviders, [provider]: checked };
    state.generationKeyVerification[provider] = checked.verification ?? null;
    renderSettings();
  } finally {
    button.textContent = original;
    renderSettings();
  }
}

async function deleteGeminiKeyFromUi() {
  const provider = activeGenerationProvider();
  const deleted = await api(`/api/secrets/generation/${provider}`, { method: "POST", body: JSON.stringify({ delete: true }) });
  state.generationProviders = { ...state.generationProviders, [provider]: deleted };
  state.generationKeyVerification[provider] = null;
  $("gemini-key").value = "";
  renderSettings();
  log(`Saved ${generationProviderUi[provider].name} key removed.`);
}

async function generateImageFromUi() {
  const prompt = $("image-prompt").value.trim();
  if (!prompt) return log("Describe the image to generate first.");
  const provider = activeGenerationProvider();
  const button = $("generate-image");
  state.aiBusy = true;
  button.disabled = true;
  const original = button.textContent;
  button.textContent = "Generating…";
  try {
    const result = await tool("generate_image", { prompt, provider });
    if (result.mediaRef) {
      state.selectedClip = null;
      state.selectedClips = new Set();
      state.selectedMedia = result.mediaRef;
      renderMedia();
      renderTimeline();
      renderSelection();
      document.querySelector(`.media-item[data-media-id="${cssEscape(result.mediaRef)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    $("image-prompt").value = "";
    log("Image generated and added to the media library.");
  } finally {
    state.aiBusy = false;
    button.disabled = false;
    button.textContent = original;
    renderSettings();
  }
}

export function initGeneration() {
  $("save-gemini-key").onclick = () => saveGeminiKeyFromUi().catch((error) => log(error.message));
  $("verify-gemini-key").onclick = () => verifyGeminiKeyFromUi().catch((error) => log(error.message));
  $("delete-gemini-key").onclick = () => deleteGeminiKeyFromUi().catch((error) => log(error.message));
  $("generation-provider").onchange = () => saveAppSettingsFromUi({ generationProvider: $("generation-provider").value })
    .then(() => refresh())
    .catch((error) => log(error.message));

  $("generate-image").onclick = () => generateImageFromUi().catch((error) => log(error.message));
}
