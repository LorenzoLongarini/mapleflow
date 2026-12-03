import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deleteCredential, getCredential, setCredential } from "../src/app/credentialStore.js";
import { readAppSettings, writeAppSettings } from "../src/app/appSettings.js";

test("app settings persist under LOCALAPPDATA", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-app-settings-"));
  const originalLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  try {
    assert.equal((await readAppSettings()).whisperModel, "large-v3-turbo-q5_0");
    assert.equal((await writeAppSettings({ whisperModel: "small" })).whisperModel, "small");
    assert.equal((await readAppSettings()).whisperModel, "small");
  } finally {
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("legacy Gemini subtitle settings migrate to local transcription", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-local-transcription-"));
  const originalLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  try {
    await fs.mkdir(path.join(root, "MapleFlow"), { recursive: true });
    await fs.writeFile(path.join(root, "MapleFlow", "settings.json"), JSON.stringify({ transcriptionEngine: "gemini" }));
    assert.equal((await readAppSettings()).transcriptionEngine, "whisper");
  } finally {
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("recent projects are pruned when their package no longer exists", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapleflow-app-recents-"));
  const originalLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  const existing = path.join(root, "Existing.mapleflow");
  const removed = path.join(root, "Removed.mapleflow");
  try {
    await fs.mkdir(existing);
    await fs.mkdir(removed);
    await writeAppSettings({ recentProjects: [removed, existing] });
    await fs.rm(removed, { recursive: true, force: true });

    const settings = await readAppSettings();
    assert.deepEqual(settings.recentProjects, [existing]);
    const stored = JSON.parse(await fs.readFile(path.join(root, "MapleFlow", "settings.json"), "utf8")) as { recentProjects: string[] };
    assert.deepEqual(stored.recentProjects, [existing]);
  } finally {
    if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalLocalAppData;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("credential store saves and deletes an isolated secret", async (t) => {
  const name = `test-${randomUUID()}`;
  try {
    try {
      await setCredential(name, "secret-value");
    } catch (error) {
      // Windows Credential Manager is unavailable in a non-interactive CI
      // session (for example when the logon token has expired).  That is an
      // environment limitation, not a weaker storage contract in the app.
      const message = error instanceof Error ? error.message : String(error);
      if (/session|access|credential manager|logon/i.test(message)) {
        t.skip(`Windows Credential Manager is unavailable: ${message}`);
        return;
      }
      throw error;
    }
    assert.equal(await getCredential(name), "secret-value");
  } finally {
    await deleteCredential(name).catch(() => false);
  }
  assert.equal(await getCredential(name), undefined);
});
