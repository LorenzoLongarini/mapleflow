import { startMapleFlowUiServer } from "./ui/server.js";

interface CliArgs {
  projectPath?: string;
  port?: number;
  createProject?: boolean;
}

const args = parseArgs(process.argv.slice(2));
const server = await startMapleFlowUiServer({
  projectPath: args.projectPath,
  port: args.port,
  createProject: args.createProject
});

console.log(`MapleFlow UI listening at ${server.url}`);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

function parseArgs(argv: string[]): CliArgs {
  const parsed: CliArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--project") {
      parsed.projectPath = argv[++index];
    } else if (arg === "--port") {
      parsed.port = Number(argv[++index]);
    } else if (arg === "--create") {
      parsed.createProject = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}
