import { removeStaleTempDirectories } from "./core/files.js";
import { startMapleFlowMcpHttpServer } from "./mcp/http.js";
import { startMapleFlowMcpStdioServer } from "./mcp/stdio.js";
import { attachEnvVar, endpointEnvVar, projectPathEnvVar } from "./mcp/launch.js";

interface CliArgs {
  transport: "http" | "stdio";
  projectPath?: string;
  port?: number;
  host?: string;
  createProject?: boolean;
  attach?: boolean;
  attachUrl?: string;
  help?: boolean;
}

const usage = `MapleFlow MCP server

Usage:
  mapleflow-mcp [--stdio | --http] [options]

Transports:
  --http                 Streamable HTTP on 127.0.0.1:19789/mcp (default).
  --stdio                stdio JSON-RPC, for Claude Code / Claude Desktop / Codex.

Options:
  --project <path>       Project package to open. Defaults to $${projectPathEnvVar},
                         then the most recent project, then the default package.
  --create               Create the project package when it does not exist.
  --port <number>        HTTP port (--http only).
  --host <address>       HTTP host (--http only).
  --attach-url <url>     Endpoint probed for a running MapleFlow window
                         (--stdio only, default $${endpointEnvVar}).
  --no-attach            Never reuse a running window; always open the package
                         directly (--stdio only, or $${attachEnvVar}=0).
  -h, --help             Show this help.`;

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  process.stdout.write(`${usage}\n`);
  process.exit(0);
}

const server = args.transport === "stdio"
  ? await startMapleFlowMcpStdioServer({
      projectPath: args.projectPath,
      createProject: args.createProject,
      attach: args.attach,
      attachUrl: args.attachUrl
    })
  : await startHttp();

void removeStaleTempDirectories();

const shutdown = async () => {
  await server.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
// A stdio client ends the session by closing the pipe, not by sending a signal.
if (args.transport === "stdio") process.stdin.once("close", () => void shutdown());

async function startHttp() {
  const running = await startMapleFlowMcpHttpServer({
    projectPath: args.projectPath,
    port: args.port,
    host: args.host,
    createProject: args.createProject
  });
  console.log(`MapleFlow MCP server listening at ${running.url}`);
  return running;
}

function parseArgs(argv: string[]): CliArgs {
  const parsed: CliArgs = { transport: "http" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--stdio") {
      parsed.transport = "stdio";
    } else if (arg === "--http") {
      parsed.transport = "http";
    } else if (arg === "--project") {
      parsed.projectPath = argv[++index];
    } else if (arg === "--port") {
      parsed.port = Number(argv[++index]);
    } else if (arg === "--host") {
      parsed.host = argv[++index];
    } else if (arg === "--create") {
      parsed.createProject = true;
    } else if (arg === "--attach") {
      parsed.attach = true;
    } else if (arg === "--no-attach") {
      parsed.attach = false;
    } else if (arg === "--attach-url") {
      parsed.attachUrl = argv[++index];
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}\n\n${usage}`);
    }
  }
  return parsed;
}
