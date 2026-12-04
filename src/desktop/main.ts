import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { removeStaleTempDirectories } from "../core/files.js";
import { appPath } from "../core/paths.js";
import { startMapleFlowUiServer, type RunningUiServer } from "../ui/server.js";

interface DesktopArgs {
  projectPath?: string;
  port?: number;
  createProject?: boolean;
}

let server: RunningUiServer | undefined;
let isQuitting = false;

app.setName("MapleFlow");

ipcMain.handle("choose-media-files", async () => {
  const result = await dialog.showOpenDialog({
    title: "Import Media",
    properties: ["openFile", "multiSelections"],
    filters: [
      {
        name: "Media",
        extensions: [
          "mp4",
          "mov",
          "m4v",
          "webm",
          "mp3",
          "wav",
          "aac",
          "m4a",
          "aiff",
          "aif",
          "flac",
          "png",
          "jpg",
          "jpeg",
          "tiff",
          "heic",
          "webp",
          "json",
          "lottie"
        ]
      },
      { name: "All Files", extensions: ["*"] }
    ]
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle("choose-project-open", async () => {
  const result = await dialog.showOpenDialog({
    title: "Open MapleFlow Project",
    properties: ["openDirectory"],
    buttonLabel: "Open",
    defaultPath: app.getPath("documents")
  });
  if (result.canceled || !result.filePaths[0]) return null;
  app.addRecentDocument(result.filePaths[0]);
  return result.filePaths[0];
});

ipcMain.handle("choose-project-save", async (_event, defaultPath?: string) => {
  const result = await dialog.showSaveDialog({
    title: "Save MapleFlow Project",
    buttonLabel: "Save",
    defaultPath: defaultPath ?? path.join(app.getPath("documents"), "Untitled.mapleflow"),
    filters: [{ name: "MapleFlow Project", extensions: ["mapleflow"] }]
  });
  if (result.canceled || !result.filePath) return null;
  app.addRecentDocument(result.filePath);
  return result.filePath;
});

ipcMain.handle("choose-export-save", async (_event, defaultPath?: string) => {
  const result = await dialog.showSaveDialog({
    title: "Export Video",
    buttonLabel: "Export",
    defaultPath: defaultPath ?? path.join(app.getPath("videos"), "export.mp4"),
    filters: [
      { name: "MP4 Video", extensions: ["mp4"] },
      { name: "WebM Video", extensions: ["webm"] }
    ]
  });
  if (result.canceled || !result.filePath) return null;
  return result.filePath;
});

app.whenReady()
  .then(async () => {
    const args = parseArgs(process.argv.slice(2));
    if (args.projectPath) app.addRecentDocument(args.projectPath);
    server = await startMapleFlowUiServer({
      projectPath: args.projectPath,
      port: args.port ?? 0,
      createProject: args.createProject
    });
    await createWindow(server.url);
    void removeStaleTempDirectories();
  })
  .catch((error: unknown) => {
    dialog.showErrorBox(
      "MapleFlow",
      error instanceof Error ? error.message : "Unable to start the desktop app."
    );
    app.quit();
  });

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0 && server) {
    void createWindow(server.url);
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  if (!server || isQuitting) return;
  event.preventDefault();
  isQuitting = true;
  const runningServer = server;
  server = undefined;
  void runningServer.close().finally(() => app.quit());
});

async function createWindow(url: string): Promise<void> {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1360,
    minHeight: 760,
    backgroundColor: "#050b15",
    icon: appPath("assets", "MapleFlowIcon.png"),
    title: "MapleFlow",
    webPreferences: {
      preload: path.join(moduleDirectory(), "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  window.setMenuBarVisibility(false);
  await window.loadURL(url);
}

function moduleDirectory(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

function parseArgs(argv: string[]): DesktopArgs {
  const parsed: DesktopArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--project") {
      parsed.projectPath = argv[++index];
    } else if (arg === "--port") {
      parsed.port = Number(argv[++index]);
    } else if (arg === "--create") {
      parsed.createProject = true;
    } else if (/\.mapleflow$/i.test(arg)) {
      parsed.projectPath = arg;
    } else if (arg.endsWith(".js")) {
      continue;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return parsed;
}
