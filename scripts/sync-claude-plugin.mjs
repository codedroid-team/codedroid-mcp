#!/usr/bin/env node
/**
 * Brings claude-plugin/ in line with the package: the skills, the license, the icon and the version.
 *
 * claude-plugin/ is what the Claude plugin directory lists (see docs/reference.md): two skills and
 * CodeDroid's hosted MCP server, scoped to testing the user's own app. Its skills are made from
 * skills/ by directory-skills.mjs, so edit skills/ and run this. test/claude-plugin.test.mjs fails
 * until it has been run.
 *
 * Run: node scripts/sync-claude-plugin.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../src/version.js";
import { DIRECTORY_SKILLS, directorySkill } from "./directory-skills.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(root, "claude-plugin");

fs.rmSync(path.join(plugin, "skills"), { recursive: true, force: true });
for (const name of DIRECTORY_SKILLS) {
  const text = fs.readFileSync(path.join(root, "skills", name, "SKILL.md"), "utf8");
  fs.mkdirSync(path.join(plugin, "skills", name), { recursive: true });
  fs.writeFileSync(path.join(plugin, "skills", name, "SKILL.md"), directorySkill(name, text));
}
fs.copyFileSync(path.join(root, "LICENSE"), path.join(plugin, "LICENSE"));
fs.mkdirSync(path.join(plugin, "assets"), { recursive: true });
fs.copyFileSync(path.join(root, "assets", "icon.png"), path.join(plugin, "assets", "icon.png"));

const manifest = path.join(plugin, ".claude-plugin", "plugin.json");
const json = JSON.parse(fs.readFileSync(manifest, "utf8"));
json.version = VERSION;
fs.writeFileSync(manifest, `${JSON.stringify(json, null, 2)}\n`);
console.log(`claude-plugin/ at ${VERSION}: ${DIRECTORY_SKILLS.length} skills, LICENSE, icon`);
