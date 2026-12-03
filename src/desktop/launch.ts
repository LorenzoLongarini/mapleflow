import { spawn } from "node:child_process";
import path from "node:path";

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electronBin = process.platform === "win32"
  ? path.resolve("node_modules", ".bin", "electron.cmd")
  : path.resolve("node_modules", ".bin", "electron");

const child = spawn(
  electronBin,
  ["dist/src/desktop/main.js", ...process.argv.slice(2)],
  {
    stdio: "inherit",
    env
  }
);

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});

child.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
