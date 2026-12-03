import { api } from "./api.js";
import { $, escapeHtml } from "./dom.js";
import { cancelActiveExport } from "./export.js";
import { withGlobalLoader } from "./loader.js";
import { log } from "./log.js";
import { refresh } from "./refresh.js";
import { state } from "./state.js";
import { basenamePath, normalizePathInput } from "./util.js";

export function renderProject() {
  const projectPath = state.project?.projectPath;
  $("project-path").textContent = projectPath ? basenamePath(projectPath) : "Untitled";
  $("project-path").title = projectPath ?? "";
  const recover = $("recover-project");
  recover.hidden = !state.recovery?.available;
  recover.title = state.recovery?.updatedAt
    ? `Restore previous saved snapshot from ${new Date(state.recovery.updatedAt).toLocaleString()}`
    : "Restore previous saved project snapshot";
  $("delete-project").disabled = !state.project?.canSave;
}

async function chooseProjectOpenPath() {
  if (window.mapleFlowDesktop?.chooseProjectOpen) {
    return window.mapleFlowDesktop.chooseProjectOpen();
  }
  return normalizePathInput(window.prompt("Project path", state.project?.projectPath ?? "") ?? "");
}

async function chooseProjectSavePath(defaultPath = undefined) {
  if (window.mapleFlowDesktop?.chooseProjectSave) {
    return window.mapleFlowDesktop.chooseProjectSave(defaultPath);
  }
  return normalizePathInput(window.prompt("Save project path", defaultPath ?? "") ?? "");
}

export async function createProjectFromUi() {
  const projectPath = await chooseProjectSavePath();
  if (!projectPath) return;
  await withGlobalLoader("Creating project…", async () => {
    await api("/api/project/create", {
      method: "POST",
      body: JSON.stringify({ projectPath })
    });
    clearSelection();
    log(`project: created ${projectPath}`);
    await refresh();
  });
}

export async function openProjectFromUi() {
  const projectPath = await chooseProjectOpenPath();
  if (!projectPath) return;
  await withGlobalLoader("Opening project…", async () => {
    await api("/api/project/open", {
      method: "POST",
      body: JSON.stringify({ projectPath })
    });
    clearSelection();
    log(`project: opened ${projectPath}`);
    await refresh();
  });
}

export async function saveProjectAsFromUi() {
  const projectPath = await chooseProjectSavePath(state.project?.projectPath ?? undefined);
  if (!projectPath) return;
  await withGlobalLoader("Saving project copy…", async () => {
    await api("/api/project/save_as", {
      method: "POST",
      body: JSON.stringify({ projectPath })
    });
    log(`project: saved as ${projectPath}`);
    await refresh();
  });
}

export async function saveProjectFromUi() {
  await withGlobalLoader("Saving project…", async () => {
    await api("/api/tools/save", { method: "POST", body: JSON.stringify({}) });
    log("Saved.");
    await refresh();
  });
}

async function restoreRecoveryFromUi() {
  if (!state.recovery?.available) return;
  await withGlobalLoader("Restoring project…", async () => {
    await api("/api/project/recovery/restore", {
      method: "POST",
      body: JSON.stringify({})
    });
    state.selectedMedia = null;
    state.selectedClip = null;
    state.selectedClips = new Set();
    log("Recovery snapshot restored.");
    await refresh();
  });
}

async function deleteProjectFromUi() {
  const projectPath = state.project?.projectPath;
  if (!projectPath) return log("There is no saved project to delete.");
  const name = basenamePath(projectPath).replace(/\.mapleflow$/i, "") || "this project";
  if (!window.confirm(`Delete "${name}" and all media stored inside it? This cannot be undone.`)) return;
  if (state.exportActive) await cancelActiveExport();
  await withGlobalLoader("Deleting project…", async () => {
    await api("/api/project/delete", { method: "POST", body: JSON.stringify({}) });
    clearSelection();
    await refresh();
    showProjectGate();
    log(`project: deleted ${projectPath}`);
  });
}

export function showProjectGate() {
  const list = $("gate-recents");
  const recents = state.settings?.recentProjects ?? [];
  list.innerHTML = "";
  if (recents.length === 0) {
    list.innerHTML = `<div class="meta">No recent projects yet.</div>`;
  }
  for (const entry of recents) {
    const item = document.createElement("button");
    item.className = "gate-recent";
    item.innerHTML = `<strong>${escapeHtml(basenamePath(entry).replace(/\.mapleflow$/i, ""))}</strong><span class="meta">${escapeHtml(entry)}</span>`;
    item.onclick = () => openProjectPathFromGate(entry).catch((error) => log(error.message));
    list.appendChild(item);
  }
  const canDeleteCurrent = Boolean(state.project?.canSave && state.project?.projectPath);
  const deleteCurrent = $("gate-delete-current");
  deleteCurrent.hidden = false;
  deleteCurrent.disabled = !canDeleteCurrent;
  deleteCurrent.title = canDeleteCurrent
    ? "Delete the project that is currently open"
    : "Create or open a saved project before it can be deleted";
  $("gate-continue").textContent = canDeleteCurrent
    ? `Continue with "${basenamePath(state.project.projectPath)}"`
    : "Continue with a new unsaved project";
  $("project-gate").hidden = false;
}

function hideProjectGate() {
  $("project-gate").hidden = true;
}

async function openProjectPathFromGate(projectPath, create = false) {
  await withGlobalLoader(create ? "Creating project…" : "Opening project…", async () => {
    await api(create ? "/api/project/create" : "/api/project/open", {
      method: "POST",
      body: JSON.stringify({ projectPath })
    });
    clearSelection();
    hideProjectGate();
    log(`project: ${create ? "created" : "opened"} ${projectPath}`);
    await refresh();
  });
}

function createProjectFromGate() {
  const name = $("gate-new-name").value.trim().replace(/[\\/:*?"<>|]+/g, "-");
  if (!name) return log("Enter a project name first.");
  const dir = state.settings?.projectsDirectory ?? "";
  const separator = dir.includes("\\") ? "\\" : "/";
  return openProjectPathFromGate(`${dir}${separator}${name}.mapleflow`, true);
}

function clearSelection() {
  state.selectedMedia = null;
  state.selectedClip = null;
  state.selectedClips = new Set();
  state.selectedTransitionCut = null;
  state.activeTrackId = null;
  state.currentFrame = 0;
  state.timelineBasePxPerFrame = null;
  state.newClipIds.clear();
  state.thumbCache.clear();
  state.waveCache.clear();
  state.filmstripRequested.clear();
}

export function initProjectControls() {
  $("projects-home").onclick = showProjectGate;
  $("save-project-as").onclick = () => saveProjectAsFromUi().catch((error) => log(error.message));
  $("delete-project").onclick = () => deleteProjectFromUi().catch((error) => log(error.message));
  $("recover-project").onclick = () => restoreRecoveryFromUi().catch((error) => log(error.message));

  $("gate-continue").onclick = hideProjectGate;
  $("gate-delete-current").onclick = () => deleteProjectFromUi().catch((error) => log(error.message));
  $("gate-browse-project").onclick = () => chooseProjectOpenPath()
    .then((projectPath) => projectPath ? openProjectPathFromGate(projectPath) : undefined)
    .catch((error) => log(error.message));
  $("gate-create").onclick = () => Promise.resolve(createProjectFromGate()).catch((error) => log(error.message));
  $("gate-new-name").addEventListener("keydown", (event) => {
    if (event.key === "Enter") Promise.resolve(createProjectFromGate()).catch((error) => log(error.message));
  });
}
