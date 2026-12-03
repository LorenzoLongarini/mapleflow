import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { appVersion } from "../core/appInfo.js";

export interface BridgeTarget {
  /** Streamable HTTP endpoint of a running MapleFlow instance, e.g. http://127.0.0.1:19789/mcp */
  url: string;
  timeoutMs?: number;
}

export interface McpBridge {
  server: Server;
  close(): Promise<void>;
}

/**
 * Probes a MapleFlow MCP endpoint with a real initialize handshake.  A plain TCP
 * connect is not enough: port 19789 may be held by a stale process, and the UI
 * only publishes the endpoint after its session is ready.
 */
export async function probeMcpEndpoint(url: string, timeoutMs = 1500): Promise<boolean> {
  const client = new Client({ name: "mapleflow-probe", version: appVersion() });
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), timeoutMs);
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url)), { signal: timer.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
    await client.close().catch(() => undefined);
  }
}

/**
 * Wraps a running MapleFlow HTTP endpoint in a fresh MCP server so a stdio
 * client (Claude Code, Codex) drives the very session the user has open in the
 * app instead of a second, detached copy of the project on disk.
 */
export async function createMcpBridge(target: BridgeTarget): Promise<McpBridge> {
  const client = new Client({ name: "mapleflow-bridge", version: appVersion() });
  await client.connect(new StreamableHTTPClientTransport(new URL(target.url)));

  const upstream = client.getServerVersion() ?? { name: "mapleflow", version: appVersion() };
  const instructions = client.getInstructions();
  const capabilities = client.getServerCapabilities() ?? {};

  const server = new Server(
    { name: upstream.name, version: upstream.version },
    {
      capabilities: {
        ...(capabilities.tools ? { tools: capabilities.tools } : { tools: {} }),
        ...(capabilities.resources ? { resources: capabilities.resources } : {}),
        ...(capabilities.prompts ? { prompts: capabilities.prompts } : {})
      },
      instructions: instructions
        ? `${instructions}\nThe MapleFlow window is open on this project: the user sees each edit as you make it.`
        : undefined
    }
  );

  const callOptions = target.timeoutMs ? { timeout: target.timeoutMs } : undefined;

  server.setRequestHandler(ListToolsRequestSchema, async (request) =>
    client.listTools(request.params, callOptions)
  );
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    client.callTool(request.params, undefined, callOptions)
  );

  if (capabilities.resources) {
    server.setRequestHandler(ListResourcesRequestSchema, async (request) =>
      client.listResources(request.params, callOptions)
    );
    server.setRequestHandler(ListResourceTemplatesRequestSchema, async (request) =>
      client.listResourceTemplates(request.params, callOptions)
    );
    server.setRequestHandler(ReadResourceRequestSchema, async (request) =>
      client.readResource(request.params, callOptions)
    );
  }

  if (capabilities.prompts) {
    server.setRequestHandler(ListPromptsRequestSchema, async (request) =>
      client.listPrompts(request.params, callOptions)
    );
    server.setRequestHandler(GetPromptRequestSchema, async (request) =>
      client.getPrompt(request.params, callOptions)
    );
  }

  return {
    server,
    close: async () => {
      await server.close().catch(() => undefined);
      await client.close().catch(() => undefined);
    }
  };
}
