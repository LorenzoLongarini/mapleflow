import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { generationProviders, readAppSettings, recordRecentProject, removeRecentProject, writeAppSettings, type GenerationProvider } from "../app/appSettings.js";
import { credentialNames, deleteCredential, getCredential, hasCredential, setCredential } from "../app/credentialStore.js";
import { EditorSession } from "../app/editorSession.js";
import { PresetError } from "../app/presets.js";
import { ProjectStore } from "../app/projectStore.js";
import { ToolError } from "../core/errors.js";
import { isLocalRequest } from "../core/localRequests.js";
import { appPath, userDataPath } from "../core/paths.js";
import { isMapleFlowPackage } from "../core/projectPackage.js";
import {
  ensureWhisperServer,
  getWhisperDownloadProgress,
  listWhisperModels,
  startWhisperModelDownload,
  stopWhisperServer
} from "../media/whisperServer.js";

export interface UiServerOptions {
  host?: string;
  port?: number;
  projectPath?: string;
  defaultProjectPath?: string;
  createProject?: boolean;
  store?: ProjectStore;
  session?: EditorSession;
  /** Start the companion MCP endpoint (default true). */
  mcp?: boolean;
}

export interface RunningUiServer {
  url: string;
  close(): Promise<void>;
}

interface UiContext {
  session: EditorSession;
  /**
   * Project opens, saves-as and deletes all replace the live session.  Keep
   * those transitions serial so a delayed autosave or a double-click can
   * never revive a just-deleted project.
   */
  lifecycle: Promise<void>;
}

const generationProviderCredentials: Record<GenerationProvider, {
  credentialName: string;
  environmentVariable: string;
  displayName: string;
  supportsImageGeneration: boolean;
  supportsVideoGeneration: boolean;
  supportsVerification: boolean;
}> = {
  gemini: {
    credentialName: credentialNames.geminiApiKey,
    environmentVariable: "GEMINI_API_KEY",
    displayName: "Google Gemini",
    supportsImageGeneration: true,
    supportsVideoGeneration: false,
    supportsVerification: true
  },
  openai: {
    credentialName: credentialNames.openaiApiKey,
    environmentVariable: "OPENAI_API_KEY",
    displayName: "OpenAI Images",
    supportsImageGeneration: false,
    supportsVideoGeneration: false,
    supportsVerification: false
  },
  replicate: {
    credentialName: credentialNames.replicateApiKey,
    environmentVariable: "REPLICATE_API_TOKEN",
    displayName: "Replicate",
    supportsImageGeneration: false,
    supportsVideoGeneration: false,
    supportsVerification: false
  },
  stability: {
    credentialName: credentialNames.stabilityApiKey,
    environmentVariable: "STABILITY_API_KEY",
    displayName: "Stability AI",
    supportsImageGeneration: false,
    supportsVideoGeneration: false,
    supportsVerification: false
  }
};

function isGenerationProvider(value: string): value is GenerationProvider {
  return (generationProviders as readonly string[]).includes(value);
}

async function generationCredentialStatus(provider: GenerationProvider, verify = false): Promise<Record<string, unknown>> {
  const config = generationProviderCredentials[provider];
  const storedKey = await getCredential(config.credentialName).catch(() => undefined);
  const configured = storedKey !== undefined || await hasCredential(config.credentialName).catch(() => false);
  const environmentKey = process.env[config.environmentVariable]?.trim();
  const activeKey = environmentKey || storedKey;
  const response: Record<string, unknown> = {
    provider,
    displayName: config.displayName,
    configured,
    envConfigured: Boolean(environmentKey),
    keyHint: environmentKey ? "environment variable" : storedKey ? `last four: ${storedKey.slice(-4)}` : undefined,
    supportsImageGeneration: config.supportsImageGeneration,
    supportsVideoGeneration: config.supportsVideoGeneration,
    supportsVerification: config.supportsVerification
  };
  if (!verify) return response;
  if (!activeKey) return { ...response, verification: "missing", verificationMessage: `No ${config.displayName} API key is configured.` };
  if (!config.supportsVerification) {
    return { ...response, verification: "not_supported", verificationMessage: "The key is stored securely. It will be validated when this provider adapter is enabled." };
  }
  try {
    const { verifyGeminiApiKey } = await import("../media/gemini.js");
    await verifyGeminiApiKey(activeKey);
    return { ...response, verification: "valid", verificationMessage: "Key verified with Google." };
  } catch (error) {
    return {
      ...response,
      verification: "invalid",
      verificationMessage: error instanceof Error ? error.message : `Unable to verify the ${config.displayName} API key.`
    };
  }
}

async function geminiCredentialStatus(verify = false): Promise<Record<string, unknown>> {
  // A broken/missing keytar must not take the whole UI down: report the
  // credential store as unavailable and keep everything else working.
  const storedKey = await getCredential(credentialNames.geminiApiKey).catch(() => undefined);
  const configured = storedKey !== undefined || await hasCredential(credentialNames.geminiApiKey).catch(() => false);
  const environmentKey = process.env.GEMINI_API_KEY?.trim();
  const activeKey = environmentKey || storedKey;
  const response: Record<string, unknown> = {
    configured,
    envConfigured: Boolean(environmentKey),
    keyHint: environmentKey ? "environment variable" : storedKey ? `•••• ${storedKey.slice(-4)}` : undefined
  };
  if (!verify) return response;
  if (!activeKey) return { ...response, verification: "missing", verificationMessage: "No Gemini API key is configured." };
  try {
    const { verifyGeminiApiKey } = await import("../media/gemini.js");
    await verifyGeminiApiKey(activeKey);
    return { ...response, verification: "valid", verificationMessage: "Key verified with Google." };
  } catch (error) {
    return {
      ...response,
      verification: "invalid",
      verificationMessage: error instanceof Error ? error.message : "Unable to verify the Gemini API key."
    };
  }
}

export async function startMapleFlowUiServer(options: UiServerOptions = {}): Promise<RunningUiServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 19889;
  // Starting without an explicit project must be instant: keep the first
  // session in memory until the user names a project instead of creating and
  // parsing an "Untitled" package in LocalAppData on every launch.
  const projectPath = options.projectPath ?? options.defaultProjectPath;
  const store = options.store ?? (await ProjectStore.open(projectPath, {
    createIfMissing: options.createProject ?? Boolean(options.defaultProjectPath && !options.projectPath)
  }));
  const session = options.session ?? new EditorSession(store);
  session.startAutosave();
  if (store.projectPath) await recordRecentProject(store.projectPath).catch(() => undefined);
  const context: UiContext = { session, lifecycle: Promise.resolve() };

  // Companion MCP endpoint sharing the SAME live session: an LLM connected
  // to it edits exactly the project the user sees, and the browser
  // auto-refreshes via the revision counter.
  let mcpServer: { url: string; close(): Promise<void> } | undefined;
  if (options.mcp !== false) {
    try {
      const { startMapleFlowMcpHttpServer } = await import("../mcp/http.js");
      mcpServer = await startMapleFlowMcpHttpServer({ sessionProvider: () => context.session });
      console.log(`MapleFlow MCP endpoint listening at ${mcpServer.url}`);
    } catch (error) {
      console.error(`MCP endpoint unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const staticRoot = appPath("src", "ui", "static");
  const assetRoot = appPath("assets");

  const server = http.createServer((req, res) => {
    // The API imports, reads and writes files: a web page must not reach it.
    if (!isLocalRequest(req, host)) {
      writeJson(res, 403, { error: "MapleFlow only answers requests made from this computer." });
      return;
    }
    void handleRequest(req, res, context, staticRoot, assetRoot).catch((error: unknown) => {
      // A refused edit ("overlaps an existing clip") is the request's fault, not a server failure.
      const refused = error instanceof ToolError || error instanceof PresetError;
      writeJson(res, refused ? 400 : 500, { error: error instanceof Error ? error.message : "Internal server error" });
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  return {
    url: `http://${host}:${boundPort}`,
    close: async () => {
      context.session.cancelExport();
      await stopWhisperServer().catch(() => undefined);
      await mcpServer?.close().catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        context.session.stopAutosave();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: UiContext,
  staticRoot: string,
  assetRoot: string
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  if (url.pathname === "/api/timeline") {
    writeJson(res, 200, context.session.getTimeline({ expandCaptions: true }));
    return;
  }
  if (url.pathname === "/api/media") {
    writeJson(res, 200, context.session.getMedia());
    return;
  }
  if (url.pathname === "/api/settings") {
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const patch: Record<string, unknown> = {};
      if (typeof body.whisperEndpoint === "string") patch.whisperEndpoint = body.whisperEndpoint;
      if (typeof body.whisperModel === "string") patch.whisperModel = body.whisperModel;
      if (typeof body.generationProvider === "string" && isGenerationProvider(body.generationProvider)) {
        patch.generationProvider = body.generationProvider;
      }
      writeJson(res, 200, { ...(await writeAppSettings(patch)), projectsDirectory: defaultProjectsDirectory() });
    } else {
      writeJson(res, 200, { ...(await readAppSettings()), projectsDirectory: defaultProjectsDirectory() });
    }
    return;
  }
  if (url.pathname === "/api/secrets/gemini") {
    let verify = false;
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      if (apiKey) {
        await setCredential(credentialNames.geminiApiKey, apiKey);
        verify = true;
      }
      else if (body.delete === true) await deleteCredential(credentialNames.geminiApiKey);
      verify ||= body.verify === true;
    }
    writeJson(res, 200, await geminiCredentialStatus(verify));
    return;
  }
  if (url.pathname === "/api/secrets/generation") {
    const providers = await Promise.all(generationProviders.map(async (provider) => [
      provider,
      await generationCredentialStatus(provider)
    ] as const));
    writeJson(res, 200, { providers: Object.fromEntries(providers) });
    return;
  }
  const generationSecretMatch = /^\/api\/secrets\/generation\/([^/]+)$/.exec(url.pathname);
  if (generationSecretMatch) {
    const providerId = decodeURIComponent(generationSecretMatch[1]);
    if (!isGenerationProvider(providerId)) {
      writeJson(res, 404, { error: "Unknown generation provider." });
      return;
    }
    let verify = false;
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      const config = generationProviderCredentials[providerId];
      if (apiKey) {
        await setCredential(config.credentialName, apiKey);
        verify = config.supportsVerification;
      } else if (body.delete === true) {
        await deleteCredential(config.credentialName);
      }
      verify ||= body.verify === true;
    }
    writeJson(res, 200, await generationCredentialStatus(providerId, verify));
    return;
  }
  if (url.pathname === "/api/whisper/status") {
    if (req.method !== "POST") {
      writeJson(res, 405, { error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    const settings = await readAppSettings();
    const endpoint = typeof body.endpoint === "string" && body.endpoint.trim() ? body.endpoint.trim() : settings.whisperEndpoint;
    if (endpoint === "local") {
      const localEndpoint = await ensureWhisperServer(settings.whisperModel);
      writeJson(res, 200, { endpoint: `${localEndpoint}/inference`, mode: "whisperCpp", model: settings.whisperModel });
    } else {
      const { checkWhisperEndpoint } = await import("../media/whisper.js");
      writeJson(res, 200, await checkWhisperEndpoint(endpoint));
    }
    return;
  }
  if (url.pathname === "/api/whisper/models") {
    const settings = await readAppSettings();
    writeJson(res, 200, { models: await listWhisperModels(settings.whisperModel), activeModel: settings.whisperModel });
    return;
  }
  if (url.pathname === "/api/whisper/models/download") {
    if (req.method !== "POST") {
      writeJson(res, 405, { error: "POST required" });
      return;
    }
    const body = await readJsonBody(req);
    if (typeof body.modelId !== "string" || !body.modelId.trim()) throw new Error("modelId is required.");
    writeJson(res, 202, startWhisperModelDownload(body.modelId.trim()));
    return;
  }
  if (url.pathname === "/api/whisper/models/download/progress") {
    writeJson(res, 200, getWhisperDownloadProgress());
    return;
  }
  if (url.pathname === "/api/transcription/progress") {
    writeJson(res, 200, context.session.getTranscriptionProgress());
    return;
  }
  if (url.pathname === "/api/audio-cleanup/progress") {
    writeJson(res, 200, context.session.getAudioCleanupProgress());
    return;
  }
  if (url.pathname === "/api/export/progress") {
    writeJson(res, 200, context.session.getExportProgress());
    return;
  }
  if (url.pathname === "/api/export/cancel") {
    if (req.method !== "POST") {
      writeJson(res, 405, { error: "POST required" });
      return;
    }
    writeJson(res, 200, context.session.cancelExport());
    return;
  }
  if (url.pathname === "/api/lottie/search") {
    writeJson(res, 200, await searchLottieFilesCatalog(url.searchParams.get("q")?.trim() ?? ""));
    return;
  }
  if (url.pathname === "/api/project") {
    writeJson(res, 200, context.session.getProjectInfo());
    return;
  }
  if (url.pathname === "/api/project/recovery") {
    writeJson(res, 200, await context.session.getProjectRecovery());
    return;
  }
  if (url.pathname === "/api/project/recovery/restore") {
    writeJson(res, 200, await context.session.restoreProjectRecovery());
    return;
  }
  if (url.pathname === "/api/project/open") {
    const body = req.method === "POST" ? await readJsonBody(req) : {};
    writeJson(res, 200, await openProject(context, body));
    return;
  }
  if (url.pathname === "/api/project/create") {
    const body = req.method === "POST" ? await readJsonBody(req) : {};
    writeJson(res, 200, await openProject(context, body, true));
    return;
  }
  if (url.pathname === "/api/project/save_as") {
    const body = req.method === "POST" ? await readJsonBody(req) : {};
    writeJson(res, 200, await saveProjectAs(context, body));
    return;
  }
  if (url.pathname === "/api/project/delete") {
    if (req.method !== "POST") {
      writeJson(res, 405, { error: "POST required" });
      return;
    }
    writeJson(res, 200, await deleteProject(context));
    return;
  }
  if (url.pathname.startsWith("/api/tools/")) {
    const tool = url.pathname.slice("/api/tools/".length);
    const body = req.method === "POST" ? await readJsonBody(req) : {};
    writeJson(res, 200, await callTool(context.session, tool, body));
    return;
  }
  const mediaRawMatch = /^\/api\/media\/([^/]+)\/raw$/.exec(url.pathname);
  if (mediaRawMatch) {
    const filePath = context.session.resolveMediaByRef(mediaRawMatch[1]);
    if (!filePath) { res.writeHead(404); res.end(); return; }
    try {
      await sendMediaFile(req, res, filePath);
    } catch { res.writeHead(404); res.end(); }
    return;
  }
  const mediaPreviewMatch = /^\/api\/media\/([^/]+)\/preview$/.exec(url.pathname);
  if (mediaPreviewMatch) {
    const filePath = context.session.resolvePreviewMediaByRef(mediaPreviewMatch[1]);
    if (!filePath) { res.writeHead(404); res.end(); return; }
    try {
      await sendMediaFile(req, res, filePath);
    } catch { res.writeHead(404); res.end(); }
    return;
  }
  if (url.pathname.startsWith("/assets/")) {
    const assetPath = decodeURIComponent(url.pathname.slice("/assets/".length));
    await sendFile(res, path.join(assetRoot, assetPath), assetRoot);
    return;
  }
  const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  await sendFile(res, path.join(staticRoot, file), staticRoot);
}

async function openProject(context: UiContext, body: Record<string, unknown>, createIfMissing = false): Promise<unknown> {
  return runProjectLifecycle(context, () => openProjectUnsafe(context, body, createIfMissing));
}

async function openProjectUnsafe(context: UiContext, body: Record<string, unknown>, createIfMissing = false): Promise<unknown> {
  const projectPath = projectPathValue(body.projectPath, "projectPath", createIfMissing);
  let store: ProjectStore;
  try {
    store = await ProjectStore.open(projectPath, { createIfMissing });
  } catch (error) {
    if (!createIfMissing) await removeRecentProject(projectPath).catch(() => undefined);
    throw error;
  }
  context.session.cancelExport();
  context.session.stopAutosave();
  context.session = new EditorSession(store);
  context.session.startAutosave();
  await recordRecentProject(projectPath).catch(() => undefined);
  return context.session.getProjectInfo();
}

async function saveProjectAs(context: UiContext, body: Record<string, unknown>): Promise<unknown> {
  return runProjectLifecycle(context, async () => {
    const projectPath = projectPathValue(body.projectPath, "projectPath", true);
    await context.session.exportProject({ mode: "mapleflow", outputPath: projectPath, overwrite: true });
    return openProjectUnsafe(context, { projectPath });
  });
}

/**
 * Delete only the currently open package, then immediately move to an
 * in-memory session.  Renaming is fast and atomic on the same volume; the
 * potentially slow recursive removal happens in the background, so creating
 * the next project is never held hostage by a large media folder.
 */
async function deleteProject(context: UiContext): Promise<unknown> {
  return runProjectLifecycle(context, async () => {
    const projectPath = context.session.getProjectInfo().projectPath;
    if (typeof projectPath !== "string" || !projectPath) throw new Error("There is no saved project to delete.");
    const resolvedProjectPath = path.resolve(projectPath);
    if (!isMapleFlowPackage(resolvedProjectPath)) {
      throw new Error("Only MapleFlow project packages can be deleted here.");
    }

    context.session.cancelExport();
    context.session.stopAutosave();
    const tombstone = `${resolvedProjectPath}.deleting-${process.pid}-${Date.now()}`;
    try {
      await fs.rename(resolvedProjectPath, tombstone);
    } catch (error) {
      const code = typeof error === "object" && error && "code" in error ? error.code : undefined;
      if (code === "ENOENT") await removeRecentProject(resolvedProjectPath).catch(() => undefined);
      else throw error;
    }
    await removeRecentProject(resolvedProjectPath).catch(() => undefined);

    // Do not create another package called Untitled: it would show up in
    // Recent Projects and make the first project flow slower again.
    const store = await ProjectStore.open();
    context.session = new EditorSession(store);
    context.session.startAutosave();

    void fs.rm(tombstone, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(`Unable to finish deleting ${resolvedProjectPath}:`, error);
    });
    return {
      deletedProjectPath: resolvedProjectPath,
      deletionPending: true,
      project: context.session.getProjectInfo()
    };
  });
}

/** Serialize only destructive session replacement operations. */
async function runProjectLifecycle<T>(context: UiContext, work: () => Promise<T>): Promise<T> {
  const previous = context.lifecycle.catch(() => undefined);
  let release!: () => void;
  context.lifecycle = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

async function callTool(session: EditorSession, tool: string, body: Record<string, unknown>): Promise<unknown> {
  switch (tool) {
    case "save":
      return session.saveProject();
    case "set_project_settings":
      return session.setProjectSettings(body);
    case "inspect_media":
      return session.inspectMedia(body);
    case "render_preview_frame":
      return session.renderPreviewFrame(body);
    case "import_media":
      return session.importMedia(body);
    case "relink_media":
      return session.relinkMedia(body);
    case "delete_media":
      return session.deleteMedia(body);
    case "attach_lottie_proxy":
      return session.attachLottieProxy(body);
    case "attach_video_preview_proxy":
      return session.attachVideoPreviewProxy(body);
    case "set_keyframes":
      return session.setKeyframes(body);
    case "add_clips":
      return session.addClips(body);
    case "insert_clips":
      return session.insertClips(body);
    case "add_tracks":
      return session.addTracks(body);
    case "add_texts":
      return session.addTexts(body);
    case "add_captions":
      return session.addCaptions(body);
    case "remove_clips":
      return session.removeClips(body);
    case "remove_tracks":
      return session.removeTracks(body);
    case "move_tracks":
      return session.moveTracks(body);
    case "set_track_properties":
      return session.setTrackProperties(body);
    case "move_clips":
      return session.moveClips(body);
    case "group_clips":
      return session.groupClips(body);
    case "ungroup_clips":
      return session.ungroupClips(body);
    case "set_clip_properties":
      return session.setClipProperties(body);
    case "apply_effect":
      return session.applyEffect(body);
    case "remove_effect":
      return session.removeEffect(body);
    case "apply_color":
      return session.applyColor(body);
    case "export_project":
      return session.exportProject(body);
    case "undo":
      return session.undo();
    case "split_clips":
      return session.splitClips(body);
    case "get_transcript":
      return session.getTranscript(body);
    case "get_audio_cleanup_status":
      return session.getAudioCleanupStatus(body);
    case "get_audio_cleanup_progress":
      return session.getAudioCleanupProgress();
    case "clean_audio":
      return session.cleanAudio(body);
    case "generate_image":
      return session.generateImage(body);
    default:
      throw new Error(`Unsupported UI tool: ${tool}`);
  }
}

interface LottieCatalogNode {
  name?: unknown;
  jsonUrl?: unknown;
  imageUrl?: unknown;
}

/**
 * Server-side proxy for the public LottieFiles GraphQL catalog (no API key
 * required): keeps the browser free of CORS concerns and the asset URLs
 * authoritative instead of scraping animation pages.
 */
async function searchLottieFilesCatalog(query: string): Promise<Record<string, unknown>> {
  const body = query
    ? {
        query: "query($q:String!){ searchPublicAnimations(query:$q, first: 24) { edges { node { name jsonUrl imageUrl } } } }",
        variables: { q: query }
      }
    : { query: "{ featuredPublicAnimations(first: 24) { edges { node { name jsonUrl imageUrl } } } }" };
  try {
    const response = await fetch("https://graphql.lottiefiles.com/2022-08", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) return { results: [], error: `LottieFiles API returned HTTP ${response.status}.` };
    const payload = await response.json() as {
      data?: {
        searchPublicAnimations?: { edges?: Array<{ node?: LottieCatalogNode }> };
        featuredPublicAnimations?: { edges?: Array<{ node?: LottieCatalogNode }> };
      };
    };
    const edges = payload.data?.searchPublicAnimations?.edges ?? payload.data?.featuredPublicAnimations?.edges ?? [];
    return {
      results: edges
        .map((edge) => edge?.node)
        .filter((node): node is LottieCatalogNode => typeof node?.jsonUrl === "string" && (node.jsonUrl as string).length > 0)
        .map((node) => ({
          name: typeof node.name === "string" && node.name.trim() ? node.name.trim() : "Animation",
          jsonUrl: node.jsonUrl,
          imageUrl: typeof node.imageUrl === "string" ? node.imageUrl : undefined
        }))
    };
  } catch (error) {
    return { results: [], error: `LottieFiles search failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function sendFile(res: ServerResponse, requestedPath: string, root: string): Promise<void> {
  const resolved = path.resolve(requestedPath);
  const relative = path.relative(path.resolve(root), resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    res.writeHead(403);
    res.end();
    return;
  }
  try {
    const data = await fs.readFile(resolved);
    res.writeHead(200, { "Content-Type": contentType(resolved), "Content-Length": data.length });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
}

async function sendMediaFile(req: IncomingMessage, res: ServerResponse, filePath: string): Promise<void> {
  const stat = await fs.stat(filePath);
  const size = stat.size;
  const type = contentType(filePath);
  const range = parseRangeHeader(req.headers.range, size);
  if (range === "invalid") {
    res.writeHead(416, {
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes */${size}`
    });
    res.end();
    return;
  }

  if (range) {
    const contentLength = range.end - range.start + 1;
    res.writeHead(206, {
      "Accept-Ranges": "bytes",
      "Content-Type": type,
      "Content-Length": contentLength,
      "Content-Range": `bytes ${range.start}-${range.end}/${size}`
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(filePath, { start: range.start, end: range.end }).pipe(res);
    return;
  }

  res.writeHead(200, {
    "Accept-Ranges": "bytes",
    "Content-Type": type,
    "Content-Length": size
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(filePath).pipe(res);
}

function parseRangeHeader(rangeHeader: string | undefined, size: number): { start: number; end: number } | "invalid" | undefined {
  if (!rangeHeader) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return "invalid";
  const [, startText, endText] = match;
  if (!startText && !endText) return "invalid";

  let start: number;
  let end: number;
  if (!startText) {
    const suffixLength = Number(endText);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0) return "invalid";
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText ? Number(endText) : size - 1;
  }

  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= size) {
    return "invalid";
  }
  return { start, end: Math.min(end, size - 1) };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function writeJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

function contentType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".html": return "text/html; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".js": return "text/javascript; charset=utf-8";
    case ".png": return "image/png";
    case ".jpg": case ".jpeg": return "image/jpeg";
    case ".svg": return "image/svg+xml";
    case ".mp4": return "video/mp4";
    case ".m4v": return "video/mp4";
    case ".mov": return "video/quicktime";
    case ".webm": return "video/webm";
    case ".mkv": return "video/x-matroska";
    case ".avi": return "video/x-msvideo";
    case ".mp3": return "audio/mpeg";
    case ".wav": return "audio/wav";
    case ".m4a": return "audio/mp4";
    case ".aac": return "audio/aac";
    case ".flac": return "audio/flac";
    case ".webp": return "image/webp";
    case ".heic": return "image/heic";
    case ".heif": return "image/heif";
    case ".avif": return "image/avif";
    case ".tif": case ".tiff": return "image/tiff";
    case ".json": return "application/json";
    default: return "application/octet-stream";
  }
}

function defaultProjectsDirectory(): string {
  return userDataPath("Projects");
}

function projectPathValue(value: unknown, pathLabel: string, appendExtension: boolean): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${pathLabel} must be a non-empty string`);
  }
  const unquoted = value.trim().replace(/^(?:\\+)?["']+/, "").replace(/(?:\\+)?["']+$/, "");
  const withExtension = appendExtension && !isMapleFlowPackage(unquoted)
    ? `${unquoted}.mapleflow`
    : unquoted;
  return path.resolve(withExtension);
}

