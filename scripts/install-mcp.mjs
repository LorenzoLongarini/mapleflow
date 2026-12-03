#!/usr/bin/env node
// Registers the MapleFlow MCP server with Claude Code, Claude Desktop and Codex,
// and installs the MapleFlow skill for Claude Code. All three clients launch MCP
// servers over stdio, so they share one command line and differ only in where
// the entry has to be written.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entryPoint = path.join(repoRoot, "dist", "src", "cli.js");
const skillSource = path.join(repoRoot, "skills", "mapleflow");

const usage = `Register the MapleFlow MCP server with Claude and Codex.

Usage:
  node scripts/install-mcp.mjs [options]

Targets (default: claude-user + skill + codex):
  --claude-user        mcpServers in ~/.claude.json (Claude Code, every folder).
  --skill              The MapleFlow skill in ~/.claude/skills/mapleflow.
  --codex              [mcp_servers.<name>] in ~/.codex/config.toml.
  --claude-desktop     %APPDATA%/Claude/claude_desktop_config.json.
  --claude-code        .mcp.json in this repository (Claude Code, this folder only).
  --all                Every target above.

Options:
  --name <name>        Server name (default: mapleflow).
  --project <path>     Pin the server to one project package.
  --no-attach          Never reuse a running MapleFlow window's live session.
  --dry-run            Print what would be written and change nothing.
  --uninstall          Remove the entry from the selected targets.
  -h, --help           Show this help.`;

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  console.log(usage);
  process.exit(0);
}

if (!options.uninstall && !(await exists(entryPoint))) {
  console.error(`Missing ${path.relative(repoRoot, entryPoint)}. Run "npm run build" first.`);
  process.exit(1);
}

const serverArgs = [entryPoint, "--stdio"];
if (options.project) serverArgs.push("--project", path.resolve(options.project));
if (options.attach === false) serverArgs.push("--no-attach");

const definition = { command: process.execPath, args: serverArgs };

const results = [];
if (options.targets.has("claude-code")) results.push(await writeJsonTarget(path.join(repoRoot, ".mcp.json")));
if (options.targets.has("claude-user")) results.push(await writeJsonTarget(path.join(os.homedir(), ".claude.json")));
if (options.targets.has("claude-desktop")) results.push(await writeJsonTarget(claudeDesktopConfigPath()));
if (options.targets.has("codex")) results.push(await writeCodexTarget(path.join(os.homedir(), ".codex", "config.toml")));
if (options.targets.has("skill")) results.push(await writeSkillTarget(path.join(os.homedir(), ".claude", "skills", "mapleflow")));

for (const result of results) console.log(result);
if (!options.dryRun && !options.uninstall) {
  console.log("");
  console.log("Restart Claude Code / Codex so the new server is picked up.");
  console.log("In Claude Code, /mcp__mapleflow__new_preset creates a preset for your videos.");
}

async function writeJsonTarget(filePath) {
  const existing = (await readJson(filePath)) ?? {};
  const servers = { ...(existing.mcpServers ?? {}) };
  if (options.uninstall) {
    if (!(options.name in servers)) return `unchanged  ${filePath} (no "${options.name}" entry)`;
    delete servers[options.name];
  } else {
    servers[options.name] = definition;
  }
  const next = { ...existing, mcpServers: servers };
  const body = `${JSON.stringify(next, null, 2)}\n`;
  if (options.dryRun) {
    return `dry-run    ${filePath}\n${indent(JSON.stringify({ mcpServers: { [options.name]: definition } }, null, 2))}`;
  }
  await backup(filePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, body, "utf8");
  return `${options.uninstall ? "removed    " : "written    "}${filePath}`;
}

async function writeCodexTarget(filePath) {
  const current = (await readText(filePath)) ?? "";
  const stripped = removeCodexBlock(current, options.name);
  if (options.uninstall) {
    if (stripped === current) return `unchanged  ${filePath} (no [mcp_servers.${options.name}] block)`;
    if (options.dryRun) return `dry-run    ${filePath} (would remove [mcp_servers.${options.name}])`;
    await backup(filePath);
    await fs.writeFile(filePath, `${stripped.trimEnd()}\n`, "utf8");
    return `removed    ${filePath}`;
  }
  const block = codexBlock(options.name, definition);
  if (options.dryRun) return `dry-run    ${filePath}\n${indent(block)}`;
  await backup(filePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const body = stripped.trim().length > 0 ? `${stripped.trimEnd()}\n\n${block}` : block;
  await fs.writeFile(filePath, body, "utf8");
  return `written    ${filePath}`;
}

async function writeSkillTarget(directory) {
  if (options.uninstall) {
    // Only remove a folder this script could have written.
    if (!(await exists(path.join(directory, "SKILL.md")))) return `unchanged  ${directory} (no skill installed)`;
    if (options.dryRun) return `dry-run    ${directory} (would remove the skill)`;
    await fs.rm(directory, { recursive: true, force: true });
    return `removed    ${directory}`;
  }
  if (options.dryRun) return `dry-run    ${directory} (would copy the MapleFlow skill)`;
  await fs.mkdir(directory, { recursive: true });
  await fs.cp(skillSource, directory, { recursive: true });
  return `written    ${directory}`;
}

function codexBlock(name, server) {
  return [
    `[mcp_servers.${name}]`,
    `command = ${tomlString(server.command)}`,
    `args = [${server.args.map(tomlString).join(", ")}]`,
    ""
  ].join("\n");
}

/**
 * Drops `[mcp_servers.<name>]` and any of its sub-tables without touching the
 * rest of a hand-maintained config.toml: a full TOML round-trip would reorder
 * and reformat everything the user wrote by hand.
 */
function removeCodexBlock(text, name) {
  const lines = text.split(/\r?\n/);
  const output = [];
  const header = new RegExp(`^\\s*\\[mcp_servers\\.${escapeRegExp(name)}(\\..+)?\\]\\s*$`);
  let skipping = false;
  for (const line of lines) {
    if (header.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping && /^\s*\[/.test(line)) skipping = false;
    if (!skipping) output.push(line);
  }
  return output.join("\n");
}

function tomlString(value) {
  // Codex config.toml uses literal strings so Windows backslashes stay literal.
  return `'${String(value).split("'").join("''")}'`;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function claudeDesktopConfigPath() {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Claude", "claude_desktop_config.json");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  return path.join(os.homedir(), ".config", "Claude", "claude_desktop_config.json");
}

async function backup(filePath) {
  if (!(await exists(filePath))) return;
  await fs.copyFile(filePath, `${filePath}.mapleflow-backup`);
}

async function readJson(filePath) {
  const text = await readText(filePath);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${error.message}`);
  }
}

async function readText(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function exists(filePath) {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function indent(text) {
  return text.split("\n").map((line) => `           ${line}`).join("\n");
}

function parseArgs(argv) {
  const allTargets = ["claude-user", "skill", "codex", "claude-desktop", "claude-code"];
  const parsed = { name: "mapleflow", targets: new Set() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (allTargets.includes(arg.slice(2)) && arg.startsWith("--")) {
      parsed.targets.add(arg.slice(2));
    } else if (arg === "--all") {
      for (const target of allTargets) parsed.targets.add(target);
    } else if (arg === "--name") {
      parsed.name = argv[++index];
    } else if (arg === "--project") {
      parsed.project = argv[++index];
    } else if (arg === "--no-attach") {
      parsed.attach = false;
    } else if (arg === "--dry-run") {
      parsed.dryRun = true;
    } else if (arg === "--uninstall") {
      parsed.uninstall = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else {
      console.error(`Unknown argument: ${arg}\n\n${usage}`);
      process.exit(1);
    }
  }
  if (parsed.targets.size === 0) {
    for (const target of ["claude-user", "skill", "codex"]) parsed.targets.add(target);
  }
  return parsed;
}
