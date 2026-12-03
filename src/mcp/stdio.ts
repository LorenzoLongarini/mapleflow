import { Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { EditorSession } from "../app/editorSession.js";
import { ProjectStore } from "../app/projectStore.js";
import { stopWhisperServer } from "../media/whisperServer.js";
import { createMcpBridge, probeMcpEndpoint } from "./bridge.js";
import { defaultMcpEndpoint, resolveProjectPath, shouldAttach, type ProjectSource } from "./launch.js";
import { createMapleFlowMcpServer } from "./server.js";

export interface McpStdioServerOptions {
  projectPath?: string;
  createProject?: boolean;
  /** Reuse a running MapleFlow window's live session when one answers (default true). */
  attach?: boolean;
  /** Endpoint probed for the live session. */
  attachUrl?: string;
  /**
   * Route stray stdout writes to stderr so a stray console.log can never corrupt
   * the JSON-RPC stream (default true; tests turn it off).
   */
  guardStdout?: boolean;
  store?: ProjectStore;
  session?: EditorSession;
}

export interface RunningMcpStdioServer {
  /** "live" when bridged to an open MapleFlow window, "standalone" when driving a package on disk. */
  mode: "live" | "standalone";
  projectPath?: string;
  projectSource?: ProjectSource;
  attachUrl?: string;
  close(): Promise<void>;
}

export async function startMapleFlowMcpStdioServer(
  options: McpStdioServerOptions = {}
): Promise<RunningMcpStdioServer> {
  const stdout = options.guardStdout === false ? undefined : redirectStrayStdout();

  try {
    const attachUrl = options.attachUrl ?? defaultMcpEndpoint();
    if (shouldAttach(options) && (await probeMcpEndpoint(attachUrl))) {
      const bridge = await createMcpBridge({ url: attachUrl });
      const transport = new StdioServerTransport(process.stdin, stdout?.channel);
      await bridge.server.connect(transport);
      log(`MapleFlow MCP (stdio) attached to the running app at ${attachUrl}`);
      return {
        mode: "live",
        attachUrl,
        close: async () => {
          await bridge.close();
          stdout?.restore();
        }
      };
    }

    const resolved = options.session || options.store
      ? undefined
      : await resolveProjectPath({ projectPath: options.projectPath, createProject: options.createProject });

    const store =
      options.store ??
      (await ProjectStore.open(resolved?.projectPath, { createIfMissing: resolved?.createIfMissing ?? options.createProject }));
    const session = options.session ?? new EditorSession(store);

    const server = await createMapleFlowMcpServer(session, { instructions: { attachment: "standalone" } });
    const transport = new StdioServerTransport(process.stdin, stdout?.channel);
    await server.connect(transport);
    log(
      store.projectPath
        ? `MapleFlow MCP (stdio) editing ${store.projectPath}${resolved ? ` (${resolved.source})` : ""}`
        : "MapleFlow MCP (stdio) running without a project package: edits stay in memory"
    );

    return {
      mode: "standalone",
      projectPath: store.projectPath,
      projectSource: resolved?.source,
      close: async () => {
        session.stopAutosave();
        session.cancelExport();
        // The speech runtime is a child process holding a model in memory.
        await stopWhisperServer().catch(() => undefined);
        await server.close().catch(() => undefined);
        stdout?.restore();
      }
    };
  } catch (error) {
    stdout?.restore();
    throw error;
  }
}

/**
 * stdio MCP servers must keep stdout free of anything that is not JSON-RPC.
 * Returns a private channel that still reaches the real stdout for the
 * transport, and points every other stdout write at stderr.  Exported so the
 * guard itself can be tested without spawning a server.
 */
export function redirectStrayStdout(): { channel: Writable; restore(): void } {
  const original = process.stdout.write.bind(process.stdout);
  const channel = new Writable({
    write(chunk: unknown, encoding: unknown, callback: (error?: Error | null) => void) {
      original(chunk as Uint8Array | string, encoding as BufferEncoding, callback);
      return true;
    }
  });
  process.stdout.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) =>
    (process.stderr.write as (...args: never[]) => boolean)(
      ...([chunk, encoding, callback].filter((value) => value !== undefined) as never[])
    )) as typeof process.stdout.write;
  return {
    channel,
    restore: () => {
      process.stdout.write = original;
    }
  };
}

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}
