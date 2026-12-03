#!/usr/bin/env node
// Removes generated output only: compiled JavaScript and packaged installers.
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const directory of ["dist", "release"]) {
  await fs.rm(path.join(root, directory), { recursive: true, force: true });
}
