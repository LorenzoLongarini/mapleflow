import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EditorSession } from "../app/editorSession.js";
import { listPresets } from "../app/presets.js";
import { appVersion } from "../core/appInfo.js";
import { buildServerInstructions, type InstructionContext } from "./instructions.js";
import { registerPrompts } from "./prompts.js";
import { Toolkit } from "./toolkit.js";
import { registerAudioTools } from "./tools/audio.js";
import { registerClipTools } from "./tools/clips.js";
import { registerMediaTools } from "./tools/media.js";
import { registerPresetTools } from "./tools/presets.js";
import { registerTextTools } from "./tools/text.js";
import { registerTimelineTools } from "./tools/timeline.js";

export interface McpServerOptions {
  /** Extra context folded into the server instructions. */
  instructions?: InstructionContext;
}

/** Builds an MCP server bound to one editor session. Transports are attached by the caller. */
export async function createMapleFlowMcpServer(
  session: EditorSession,
  options: McpServerOptions = {}
): Promise<McpServer> {
  // A broken presets folder must not stop the editor's tools from loading.
  const presets = await listPresets().catch(() => []);
  const server = new McpServer(
    { name: "mapleflow", version: appVersion() },
    {
      instructions: buildServerInstructions({
        projectPath: (session.getProjectInfo().projectPath as string | null) ?? null,
        presets: presets.map(({ id, name, description }) => ({ id, name, description })),
        ...options.instructions
      })
    }
  );

  const tools = new Toolkit(session);
  registerTimelineTools(tools);
  registerClipTools(tools);
  registerTextTools(tools);
  registerMediaTools(tools);
  registerAudioTools(tools);
  registerPresetTools(tools);
  tools.attach(server.server);
  registerPrompts(server);
  registerProjectResource(server, session);
  return server;
}

/**
 * Clients can show a resource without spending a tool call, so which package
 * is open and whether it can be saved stays visible before any edit.
 */
function registerProjectResource(server: McpServer, session: EditorSession): void {
  server.registerResource(
    "Project",
    "mapleflow://project",
    {
      description: "Path of the open MapleFlow project, whether it can be saved, and its edit revision",
      mimeType: "application/json"
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(session.getProjectInfo()) }]
    })
  );
}
