/**
 * claude-plugin/, what the Claude plugin directory lists: the directory's copy of two skills, the
 * same version as the package, CodeDroid's hosted server scoped to testing the user's own app,
 * and no local server, in the file types the directory accepts from anyone (text, SVG, PNG, JPEG,
 * GIF, WebP, fonts). Nothing in it names a tool the scoped server lacks or the local bridge.
 *
 * Run: node test/claude-plugin.test.mjs (after node scripts/sync-claude-plugin.mjs)
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DIRECTORY_SKILLS, DIRECTORY_TOOLS, directorySkill } from "../scripts/directory-skills.mjs";
import { VERSION } from "../src/version.js";

const root = new URL("../", import.meta.url);
const plugin = new URL("../claude-plugin/", import.meta.url);
const read = (url) => fs.readFileSync(url, "utf8");
// Gitignored files the OS leaves in folders; never committed, so never listed.
const OS_JUNK = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const files = (dir) =>
  fs.readdirSync(dir, { recursive: true }).filter((f) => !OS_JUNK.has(path.basename(f)) && !fs.statSync(new URL(f, dir)).isDirectory());

const manifest = JSON.parse(read(new URL(".claude-plugin/plugin.json", plugin)));
assert.equal(manifest.name, "codedroid");
assert.equal(manifest.version, VERSION, "claude-plugin/ and package.json: run scripts/sync-claude-plugin.mjs");
const local = JSON.parse(read(new URL(".claude-plugin/plugin.json", root)));
// author and homepage point at the testing pages, not the general app's.
for (const field of ["displayName", "repository", "license", "icon", "privacyPolicyUrl"]) {
  assert.deepEqual(manifest[field], local[field], `${field}: the two plugins say the same`);
}
// The portal reads supportUrl and termsOfServiceUrl from the README; documentationUrl, which it
// asks plugin.json for, points at the plugin's own README.
assert.equal(manifest.documentationUrl, "https://github.com/codedroid-team/codedroid-mcp/blob/main/claude-plugin/README.md");
for (const field of ["supportUrl", "termsOfServiceUrl"]) {
  assert.ok(!(field in manifest), `${field}: not a field the directory recognizes in plugin.json`);
}
assert.ok(fs.existsSync(new URL(manifest.icon, plugin)), "the icon the manifest names is in the folder");

const mcp = JSON.parse(read(new URL(".mcp.json", plugin)));
assert.deepEqual(Object.keys(mcp.mcpServers), ["codedroid"]);
const server = mcp.mcpServers.codedroid;
assert.equal(server.type, "http");
assert.equal(server.url, "https://orchestrator.codedroid.com/mcp/test", "the hosted server scoped to testing the user's own app");
assert.ok(!("command" in server), "nothing runs on the user's computer");
assert.ok(!("headers" in server), "no credential travels in headers: the server's OAuth signs the user in");

// The directory's copy of each skill, made from skills/.
for (const name of DIRECTORY_SKILLS) {
  const source = read(new URL(`skills/${name}/SKILL.md`, root));
  assert.equal(read(new URL(`skills/${name}/SKILL.md`, plugin)), directorySkill(name, source), `claude-plugin/skills/${name} differs: run scripts/sync-claude-plugin.mjs`);
}
const shipped = fs.readdirSync(new URL("skills/", plugin)).filter((f) => !OS_JUNK.has(f));
assert.deepEqual([...shipped].sort(), [...DIRECTORY_SKILLS].sort(), "claude-plugin/skills/ and DIRECTORY_SKILLS differ");

// Every tool the text names is one the scoped server has; nothing points at the local bridge, a
// CodeDroid task or a package to download.
const phoneTools = JSON.parse(read(new URL("test/fixtures/phone-tools.json", root))).tools.map((t) => t.name);
// `adb` is the SDK's command too, which the skills run with Claude's shell.
const bridgeOnly = ["install_apk", "codedroid_status", "codedroid_setup_phone", "batch", "record_start", "record_stop", "run_flow", "save_e2e_tests", "screencast"];
const outOfScope = [...phoneTools, ...bridgeOnly].filter((t) => !DIRECTORY_TOOLS.has(t));
assert.ok(outOfScope.includes("run_task") && outOfScope.includes("clipboard"));
const forbidden = [/local bridge/i, /`device` "any"/, /@codedroid\/mcp/, /\bnpx\b/, /nothing (is installed or )?runs? on your computer/i, /claude mcp add/];
for (const file of files(plugin).filter((f) => /\.(md|json)$/.test(f))) {
  const text = read(new URL(file, plugin));
  for (const tool of outOfScope) assert.ok(!text.includes(`\`${tool}\``), `claude-plugin/${file} names \`${tool}\`, which the directory plugin does not have`);
  for (const pattern of forbidden) assert.ok(!pattern.test(text), `claude-plugin/${file}: ${pattern}`);
}
assert.equal(read(new URL("LICENSE", plugin)), read(new URL("LICENSE", root)));
assert.ok(fs.readFileSync(new URL("assets/icon.png", plugin)).equals(fs.readFileSync(new URL("assets/icon.png", root))));

// A README of 40 words or more, and only files the directory accepts from any organization.
assert.ok(read(new URL("README.md", plugin)).split(/\s+/).length >= 40);
const allowed = /\.(md|json|yaml|yml|txt|svg|png|jpe?g|gif|webp|woff2?|ttf|otf)$|^LICENSE$/i;
const refused = new Set(["package.json", "package-lock.json", "pnpm-workspace.yaml", ".npmrc"]);
for (const file of files(plugin)) {
  const base = path.basename(file);
  assert.ok(allowed.test(base), `claude-plugin/${file}: not a file type the directory accepts`);
  assert.ok(!refused.has(base), `claude-plugin/${file}: a dependency install, accepted only from Verified organizations`);
  if (!/\.png$/.test(base)) assert.ok(!read(new URL(file, plugin)).startsWith("#!"), `claude-plugin/${file}: a script`);
}

console.log("claude-plugin.test.mjs: ALL PASS");
