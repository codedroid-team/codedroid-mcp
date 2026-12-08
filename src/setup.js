/**
 * `setup` adds CodeDroid to the coding clients on this computer:
 *
 * - Claude Code and Codex get the plugin through their own CLI, as the README's install commands
 *   do: the MCP server and the skills, updated by the client. In Claude Code, auto-update is off for
 *   a marketplace that is not Anthropic's unless the user turns it on, so `setup` turns it on.
 * - Antigravity gets the plugin copied into its global plugins folder, which the app, the IDE and
 *   the CLI all load.
 * - Cursor, VS Code, Claude Desktop, Windsurf and Zed get the MCP server in their JSON config.
 *
 * Every one launches `npx -y @codedroid/mcp@latest`, like the plugins' .mcp.json, so a new release
 * on npm reaches each client with its next start. What a release cannot reach that way, the copied
 * Antigravity plugin, `skill install` copies and configs an earlier release pinned to itself, the
 * daemon brings up to its own release when it starts (refreshInstalls).
 *
 * A client that already has some other `codedroid` server is left alone, so its tools are never
 * registered twice. A config keeps its comments and formatting, and one that cannot be read or
 * parsed is never rewritten.
 */
import { spawnSync } from "child_process";
import fs from "fs";
import { applyEdits, modify, parse } from "jsonc-parser";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { defaultSkillsDir, refreshSkills } from "./skill.js";
import { compareVersions } from "./update-check.js";
import { VERSION } from "./version.js";

const PACKAGE = "@codedroid/mcp";
const REPO = "codedroid-team/codedroid-mcp";
const PLUGIN = "codedroid@codedroid";
const MARKETPLACE = "codedroid";
const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));
/** What the Antigravity plugin is made of, as the repository root holds it for `agy plugin install`. */
const ANTIGRAVITY_PLUGIN_FILES = [".antigravity-plugin", "assets", "mcp_config.json", "skills"];

export const SERVER = { command: "npx", args: ["-y", `${PACKAGE}@latest`] };
export const MANUAL_SETUP = `https://github.com/${REPO}/blob/main/docs/reference.md#mcp-configuration`;

/**
 * Runs a client's CLI: ok, its stdout, and a one-line reason for when it failed. It runs in an
 * empty directory, so what it sees is the client's user-wide setup: from the home directory,
 * `claude mcp get` also finds a server added there in local scope, which no other project has.
 */
export function runCli(command, args, { timeout = 180_000 } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "codedroid-setup-"));
  let result;
  try {
    result = spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
      // npm-installed CLIs are .cmd shims on Windows, which only a shell runs.
      shell: process.platform === "win32",
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
  const text = result.error?.code === "ENOENT"
    ? `${command} is not on PATH`
    : result.stderr?.trim() || result.stdout?.trim() || result.error?.message || `${command} exited with ${result.status}`;
  return { ok: result.status === 0, stdout: result.stdout ?? "", reason: text.split("\n").at(-1) };
}

function appDataDir({ home, platform, env }) {
  if (platform === "darwin") return path.join(home, "Library", "Application Support");
  if (platform === "win32") return env.APPDATA ?? path.join(home, "AppData", "Roaming");
  return env.XDG_CONFIG_HOME ?? path.join(home, ".config");
}

/** Zed's config: ~/.config/zed on macOS, the platform's config directory elsewhere. */
function zedDir({ home, platform, appData }) {
  if (platform === "darwin") return path.join(home, ".config", "zed");
  return path.join(appData, platform === "win32" ? "Zed" : "zed");
}

/** Every supported client: an id for --client, a name, whether it is installed, and its setup. */
export function clients({ home = os.homedir(), platform = process.platform, env = process.env, run = runCli } = {}) {
  const appData = appDataDir({ home, platform, env });
  const onPath = (command) => () => run(command, ["--version"]).ok;
  return [
    {
      id: "claude-code",
      name: "Claude Code",
      installed: onPath("claude"),
      setup: () => setupClaudeCode(run, home),
      check: () => checkClaudeCode(run, home),
      refresh: () => enableClaudeAutoUpdate(home) && `turned on auto-update for the ${MARKETPLACE} marketplace in Claude Code`,
    },
    {
      id: "codex",
      name: "Codex",
      installed: onPath("codex"),
      setup: () => setupCodex(run, env.CODEX_HOME ?? path.join(home, ".codex")),
      check: () => checkCodex(env.CODEX_HOME ?? path.join(home, ".codex")),
    },
    antigravity({ home, platform, env }),
    jsonClient("cursor", "Cursor", path.join(home, ".cursor"), "mcp.json", "mcpServers", SERVER),
    jsonClient("vscode", "VS Code", path.join(appData, "Code", "User"), "mcp.json", "servers", { type: "stdio", ...SERVER }),
    jsonClient("claude-desktop", "Claude Desktop", path.join(appData, "Claude"), "claude_desktop_config.json", "mcpServers", SERVER),
    jsonClient("windsurf", "Windsurf", path.join(home, ".codeium", "windsurf"), "mcp_config.json", "mcpServers", SERVER),
    jsonClient("zed", "Zed", zedDir({ home, platform, appData }), "settings.json", "context_servers", SERVER),
  ];
}

/** The clients named in `only` (comma-separated ids), else every installed one. Throws on an unknown id. */
export function pickClients(all, only) {
  if (!only) return all.filter((client) => client.installed());
  const ids = only.split(",").map((id) => id.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !all.some((client) => client.id === id));
  if (unknown.length) throw new Error(`Unknown client: ${unknown.join(", ")}. Clients: ${all.map((c) => c.id).join(", ")}.`);
  return all.filter((client) => ids.includes(client.id));
}

const failed = (result) => ({ status: "failed", detail: `failed: ${result.reason}` });

/** How Claude Code's copy of the plugin stands: its version, and whether the marketplace updates itself. */
function describeClaudePlugin(plugin, home) {
  const version = plugin?.version;
  const behind = version && compareVersions(version, VERSION) < 0;
  const auto = claudeMarketplaces(home)?.[MARKETPLACE]?.autoUpdate === true;
  const has = `has the CodeDroid plugin${version ? ` ${version}` : ""}`;
  if (!behind) return `${has}, auto-update ${auto ? "on" : "off"}`;
  return auto ? `${has}, updates to ${VERSION} when Claude Code next starts` : `${has}, to update to ${VERSION}: claude plugin update ${PLUGIN}`;
}

/**
 * Each client's `check` says how CodeDroid stands there without changing anything (for doctor):
 * present (the plugin or this package's server), other (some other codedroid server), or absent.
 */
function checkClaudeCode(run, home) {
  const plugins = parseJson(run("claude", ["plugin", "list", "--json"]).stdout);
  const plugin = Array.isArray(plugins) ? plugins.find((p) => p.id === PLUGIN) : undefined;
  if (plugin) return { status: "present", detail: describeClaudePlugin(plugin, home) };
  if (run("claude", ["mcp", "get", "codedroid"]).ok) return { status: "other", detail: "has a codedroid MCP server added by hand" };
  return { status: "absent", detail: "has neither the CodeDroid plugin nor a codedroid server" };
}

/** The newest version of the plugin Codex has installed, from its cache, or undefined. */
function codexPluginVersion(codexHome) {
  try {
    return fs
      .readdirSync(path.join(codexHome, "plugins", "cache", MARKETPLACE, "codedroid"))
      .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
      .sort(compareVersions)
      .at(-1);
  } catch (e) {
    return undefined;
  }
}

function checkCodex(codexHome) {
  const config = readText(path.join(codexHome, "config.toml")) ?? "";
  if (/^\s*\[plugins\."codedroid@codedroid"\]/m.test(config)) {
    const version = codexPluginVersion(codexHome);
    const behind = version && compareVersions(version, VERSION) < 0;
    return {
      status: "present",
      detail: `has the CodeDroid plugin${version ? ` ${version}` : ""}${behind ? ` (this is ${VERSION}: run codex plugin marketplace upgrade ${MARKETPLACE}, then codex plugin add ${PLUGIN})` : ""}`,
    };
  }
  if (/^\s*\[mcp_servers\.codedroid\]/m.test(config)) return { status: "other", detail: "has a codedroid MCP server added by hand" };
  return { status: "absent", detail: `no CodeDroid in ${path.join(codexHome, "config.toml")}` };
}

function setupClaudeCode(run, home) {
  const plugins = parseJson(run("claude", ["plugin", "list", "--json"]).stdout);
  const plugin = Array.isArray(plugins) ? plugins.find((p) => p.id === PLUGIN) : undefined;
  if (plugin) {
    const turnedOn = enableClaudeAutoUpdate(home);
    return { status: turnedOn ? "updated" : "present", detail: describeClaudePlugin(plugin, home) };
  }
  if (run("claude", ["mcp", "get", "codedroid"]).ok) return { status: "skipped", detail: "already has a codedroid MCP server" };
  const install = run("claude", ["plugin", "install", "codedroid", "--marketplace", REPO]);
  if (!install.ok) return failed(install);
  const auto = enableClaudeAutoUpdate(home) || claudeMarketplaces(home)?.[MARKETPLACE]?.autoUpdate === true;
  return { status: "added", detail: `installed the CodeDroid plugin${auto ? ", auto-update on" : ""}` };
}

function claudeMarketplacesPath(home) {
  return path.join(home, ".claude", "plugins", "known_marketplaces.json");
}

/** Claude Code's record of the marketplaces it knows, or undefined when there is none it can read. */
function claudeMarketplaces(home) {
  const marketplaces = parseJson(readText(claudeMarketplacesPath(home)));
  return isObject(marketplaces) ? marketplaces : undefined;
}

/**
 * Turns on auto-update for the codedroid marketplace in Claude Code, where it is off unless the user
 * turns it on: the same field the Marketplaces tab of /plugin writes. A choice already made there,
 * on or off, stays. True when it changed the file.
 */
export function enableClaudeAutoUpdate(home = os.homedir()) {
  const marketplaces = claudeMarketplaces(home);
  const entry = marketplaces?.[MARKETPLACE];
  if (!isObject(entry) || entry.autoUpdate !== undefined) return false;
  const file = claudeMarketplacesPath(home);
  const text = readText(file);
  writeText(file, applyEdits(text, modify(text, [MARKETPLACE, "autoUpdate"], true, { formattingOptions: { insertSpaces: true, tabSize: 2 } })));
  return true;
}

function setupCodex(run, codexHome) {
  const config = readText(path.join(codexHome, "config.toml")) ?? "";
  if (/^\s*\[plugins\."codedroid@codedroid"\]/m.test(config)) return { status: "present", detail: "has the CodeDroid plugin" };
  if (/^\s*\[mcp_servers\.codedroid\]/m.test(config)) return { status: "skipped", detail: "already has a codedroid MCP server" };
  for (const args of [["plugin", "marketplace", "add", REPO], ["plugin", "add", PLUGIN]]) {
    const result = run("codex", args);
    if (!result.ok) return failed(result);
  }
  return { status: "added", detail: "installed the CodeDroid plugin" };
}

/**
 * Antigravity: the plugin, as a folder in ~/.gemini/config/plugins, where the app's Customizations
 * page lists it with its skills and MCP server. The MCP config entry earlier releases added instead
 * is removed, so the tools are not registered twice; some other codedroid server there is left alone.
 */
function antigravity({ home, platform, env }) {
  const configDir = path.join(home, ".gemini", "config");
  const configPath = path.join(configDir, "mcp_config.json");
  const pluginDir = path.join(configDir, "plugins", "codedroid");
  const apps = [
    path.join(home, ".gemini", "antigravity"),
    ...(platform === "darwin" ? ["/Applications/Antigravity.app", path.join(home, "Applications", "Antigravity.app")] : []),
    ...(platform === "win32" ? [path.join(env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Programs", "Antigravity")] : []),
  ];
  return {
    id: "antigravity",
    name: "Antigravity",
    installed: () => apps.some((dir) => fs.existsSync(dir)),
    check: () => {
      const existing = pluginManifest(pluginDir);
      if (existing?.name === "codedroid") {
        const outdated = compareVersions(existing.version, VERSION) < 0;
        return { status: "present", detail: `has the CodeDroid plugin ${existing.version}${outdated ? ` (this is ${VERSION}: the daemon updates it when it next starts, or run setup)` : ""}` };
      }
      const server = parseJson(readText(configPath))?.mcpServers?.codedroid;
      if (server) return launchesCodeDroid(server) ? { status: "present", detail: `has the server in ${configPath}` } : { status: "other", detail: `has another codedroid server in ${configPath}` };
      return { status: "absent", detail: `no CodeDroid plugin in ${pluginDir}` };
    },
    // The plugin folder, when an earlier release's `setup` made it, becomes this release's.
    refresh() {
      const existing = pluginManifest(pluginDir);
      if (existing?.name !== "codedroid" || compareVersions(existing.version, VERSION) >= 0) return null;
      const result = this.setup();
      return result.status === "updated" ? `${result.detail}, ${existing.version} to ${VERSION}` : null;
    },
    setup: () => {
      const existing = pluginManifest(pluginDir);
      if (fs.existsSync(pluginDir) && existing?.name !== "codedroid") {
        return { status: "skipped", detail: `${pluginDir} holds some other plugin, left it unchanged` };
      }
      const server = parseJson(readText(configPath))?.mcpServers?.codedroid;
      if (server && !launchesCodeDroid(server)) return { status: "skipped", detail: `already has another codedroid server in ${configPath}` };
      if (server) removeServer(configPath, "mcpServers");
      if (existing && compareVersions(existing.version, VERSION) >= 0) {
        return server ? { status: "updated", detail: `has the CodeDroid plugin, removed the duplicate server from ${configPath}` } : { status: "present", detail: "has the CodeDroid plugin" };
      }
      fs.rmSync(pluginDir, { recursive: true, force: true });
      for (const file of ANTIGRAVITY_PLUGIN_FILES) {
        fs.cpSync(path.join(PACKAGE_ROOT, file), path.join(pluginDir, file), { recursive: true });
      }
      return existing || server
        ? { status: "updated", detail: `updated the CodeDroid plugin in ${pluginDir}` }
        : { status: "added", detail: `added the CodeDroid plugin to ${pluginDir}` };
    },
  };
}

/** A plugin folder's manifest: .antigravity-plugin/plugin.json, else plugin.json at its root. */
function pluginManifest(dir) {
  return parseJson(readText(path.join(dir, ".antigravity-plugin", "plugin.json"))) ?? parseJson(readText(path.join(dir, "plugin.json")));
}

/** The version a config entry pins this package to, undefined when it is unpinned or @latest. */
function pinnedVersion(entry) {
  const pinned = entry.args.find((arg) => String(arg).startsWith(`${PACKAGE}@`))?.slice(PACKAGE.length + 1);
  return pinned && pinned !== "latest" ? pinned : undefined;
}

function jsonClient(id, name, dir, file, key, entry) {
  const configPath = path.join(dir, file);
  /** Our entry in the config, or undefined: no file, not JSON, no entry, or someone else's. */
  const ours = () => {
    const existing = parseJson(readText(configPath))?.[key]?.codedroid;
    return existing && launchesCodeDroid(existing) ? existing : undefined;
  };
  const check = () => {
    const text = readText(configPath);
    if (text === undefined) return { status: "absent", detail: `no ${configPath}` };
    const config = parseJson(text);
    if (config === undefined) return { status: "other", detail: `${configPath} is not JSON` };
    const existing = config?.[key]?.codedroid;
    if (!existing) return { status: "absent", detail: `no codedroid server in ${configPath}` };
    if (!launchesCodeDroid(existing)) return { status: "other", detail: `another codedroid server in ${configPath}` };
    const pinned = pinnedVersion(existing);
    return { status: "present", detail: `set up in ${configPath}${pinned ? ` (pinned to ${pinned}: the daemon moves it to @latest when it next starts, or run setup)` : ""}` };
  };
  // An entry an earlier release pinned to itself moves to @latest, keeping its env and the rest.
  const refresh = () => {
    const existing = ours();
    const pinned = existing && pinnedVersion(existing);
    if (!pinned) return null;
    const result = addServer(configPath, key, entry);
    return result.status === "updated" ? `moved ${configPath} from ${pinned} to @latest` : null;
  };
  return { id, name, installed: () => fs.existsSync(dir), setup: () => addServer(configPath, key, entry), check, refresh };
}

/**
 * Brings what earlier releases left on this computer up to this one, installing nothing new: the
 * Antigravity plugin folder, `skill install` copies, configs pinned to an older release, and Claude
 * Code's auto-update switch. The daemon runs it when it starts, so a new release reaches every
 * client here once any one of them launches it. Returns a line per change, for the log; a client
 * whose files it cannot update gets a line too, and the rest go on.
 */
export function refreshInstalls({ home = os.homedir(), platform = process.platform, env = process.env } = {}) {
  const lines = [];
  const noCli = () => ({ ok: false, stdout: "", reason: "not run" });
  for (const client of clients({ home, platform, env, run: noCli })) {
    if (!client.refresh) continue;
    try {
      const line = client.refresh();
      if (line) lines.push(`${client.name}: ${line}`);
    } catch (e) {
      lines.push(`${client.name}: could not update it: ${e.message}`);
    }
  }
  for (const codex of [false, true]) {
    const dir = defaultSkillsDir({ codex, home });
    try {
      const written = refreshSkills({ dir });
      if (written?.length) lines.push(`Skills: brought the ${written.length} in ${dir} up to ${VERSION}`);
    } catch (e) {
      lines.push(`Skills: could not update ${dir}: ${e.message}`);
    }
  }
  return lines;
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a config entry launches this package, so `setup` may update it. */
function launchesCodeDroid(entry) {
  return Array.isArray(entry?.args) && entry.args.some((arg) => arg === PACKAGE || String(arg).startsWith(`${PACKAGE}@`));
}

/** Removes config[key].codedroid from the JSON file at configPath, keeping the rest as it was. */
function removeServer(configPath, key) {
  const text = readText(configPath);
  writeText(configPath, applyEdits(text, modify(text, [key, "codedroid"], undefined, {})));
}

/**
 * Puts `entry` at config[key].codedroid in the JSON file at configPath, creating the file if needed.
 * An older CodeDroid entry is updated, keeping fields such as its env; any other is left alone. The
 * file may have comments and trailing commas (Zed's, VS Code's), and keeps them.
 */
export function addServer(configPath, key, entry) {
  const text = readText(configPath) ?? "";
  const config = text.trim() ? parseJson(text) : {};
  if (!isObject(config) || (config[key] !== undefined && !isObject(config[key]))) {
    return { status: "failed", detail: `could not read ${configPath} as JSON, left it unchanged. Add the server by hand: ${MANUAL_SETUP}` };
  }
  const existing = config[key]?.codedroid;
  if (existing && !launchesCodeDroid(existing)) {
    return { status: "skipped", detail: `already has another codedroid server in ${configPath}` };
  }
  const next = { ...existing, ...entry };
  if (existing && JSON.stringify(next) === JSON.stringify(existing)) return { status: "present", detail: `set up in ${configPath}` };
  const updated = text.trim()
    ? applyEdits(text, modify(text, [key, "codedroid"], next, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
    : JSON.stringify({ [key]: { codedroid: next } }, null, 2) + "\n";
  writeText(configPath, updated);
  return existing
    ? { status: "updated", detail: `updated the server in ${configPath}` }
    : { status: "added", detail: `added the server to ${configPath}` };
}

/** A file's text, or undefined if it does not exist. Any other error throws: unreadable is not empty. */
function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw e;
  }
}

/** JSON, with the comments and trailing commas some clients allow; undefined when it is not. */
function parseJson(text) {
  const errors = [];
  const value = parse(text ?? "", errors, { allowTrailingComma: true });
  return errors.length ? undefined : value;
}

/** Writes through a symlinked config (dotfile managers) and keeps its mode, never half-written. */
function writeText(file, text) {
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o644;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, target);
}
