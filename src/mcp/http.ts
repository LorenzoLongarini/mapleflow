import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { EditorSession } from "../app/editorSession.js";
import { ProjectStore } from "../app/projectStore.js";
import { isLocalRequest } from "../core/localRequests.js";
import { mapleFlowMcpHost, mapleFlowMcpPort } from "./launch.js";
import { createMapleFlowMcpServer, type McpServerOptions } from "./server.js";

export interface McpHttpServerOptions extends McpServerOptions {
  host?: string;
  port?: number;
  projectPath?: string;
  createProject?: boolean;
  store?: ProjectStore;
  session?: EditorSession;
  /** Resolve the session per request, so the app can share its live session across project switches. */
  sessionProvider?: () => EditorSession;
}

export interface RunningMcpHttpServer {
  url: string;
  close(): Promise<void>;
}

export async function startMapleFlowMcpHttpServer(options: McpHttpServerOptions = {}): Promise<RunningMcpHttpServer> {
  const host = options.host ?? mapleFlowMcpHost;
  const port = options.port ?? mapleFlowMcpPort;
  let fallbackSession = options.session;
  if (!options.sessionProvider && !fallbackSession) {
    const store = options.store ?? (await ProjectStore.open(options.projectPath, { createIfMissing: options.createProject }));
    fallbackSession = new EditorSession(store);
  }
  const sessionProvider = options.sessionProvider ?? (() => fallbackSession as EditorSession);
  const serverOptions: McpServerOptions = { instructions: options.instructions };

  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res, sessionProvider(), host, serverOptions).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      writeJson(res, 500, {
        jsonrpc: "2.0",
        error: { code: -32603, message: error instanceof Error ? error.message : "Internal server error" },
        id: null
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  return {
    url: `http://${host}:${boundPort}/mcp`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

/**
 * Stateless Streamable HTTP: each request gets its own MCP server over the
 * shared editor session, so there is no per-client state to expire or leak.
 */
async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  session: EditorSession,
  host: string,
  options: McpServerOptions
): Promise<void> {
  if (!isLocalRequest(req, host)) {
    writeJson(res, 403, { error: "MapleFlow only answers requests made from this computer." });
    return;
  }
  const requestUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? host}`);

  if (requestUrl.pathname === "/.well-known/oauth-protected-resource") {
    writeJson(res, 200, { resource: `http://${host}:${requestUrl.port || mapleFlowMcpPort}` });
    return;
  }
  if (requestUrl.pathname !== "/mcp" && requestUrl.pathname !== "/") {
    res.writeHead(404, { "Content-Length": "0" }).end();
    return;
  }
  if (!["GET", "POST", "DELETE"].includes(req.method ?? "")) {
    res.writeHead(405, { "Content-Length": "0" }).end();
    return;
  }

  const mcpServer = await createMapleFlowMcpServer(session, options);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res);
  } finally {
    await mcpServer.close().catch(() => undefined);
  }
}

function writeJson(res: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
