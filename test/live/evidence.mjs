/**
 * What a live run leaves behind so an agent can triage it without running it again: every tool
 * call with its full reply, the daemon's log, the phone's logcat, and for each failed check the
 * screen, a screenshot and that check's window of logcat. TRIAGE.md is where to start.
 *
 * Logcat is read over this computer's adb, out of band: with --relay the tools still go only
 * through CodeDroid. It is streamed for the whole run, so a busy phone's ring buffer cannot drop it.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { probe } from "../../src/local-transport.js";
import { parseDevices } from "../../src/phone-setup.js";

const APP = "com.codedroid.agent";
/** Seconds of logcat kept on each side of a failed check. */
const MARGIN_S = 3;
/** `-v epoch -v uid`: seconds, uid, pid, tid, level. */
const LINE = /^\s*(\d+\.\d+)\s+(\S+)\s+(\d+)\s+\d+\s+[VDIWEFA]\s/;
const CRASH = /FATAL EXCEPTION|ANR in |Fatal signal \d|Process com\.codedroid\.agent .*has died|Force stopping com\.codedroid\.agent/;
/** What phone.txt holds: the build, CodeDroid's version, process and accessibility, the window in front. */
const PHONE_STATE = [
  "echo build: $(getprop ro.build.fingerprint)",
  `echo codedroid pid: $(pidof ${APP})`,
  `dumpsys package ${APP} | grep -E 'versionName|versionCode|lastUpdateTime' | sed 's/^ */codedroid /'`,
  "echo accessibility: $(settings get secure enabled_accessibility_services)",
  "dumpsys window | grep -E 'mCurrentFocus|mFocusedApp' | sed 's/^ *//'",
].join("; ");

export class Evidence {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  path(...parts) {
    return path.join(this.dir, ...parts);
  }

  write(rel, content) {
    fs.mkdirSync(path.dirname(this.path(rel)), { recursive: true });
    fs.writeFileSync(this.path(rel), content);
  }

  append(rel, line) {
    fs.appendFileSync(this.path(rel), `${line}\n`);
  }

  /** The daemon's log callback. */
  daemonLog = (msg) => this.append("daemon.log", `${new Date().toISOString()} ${msg}`);
}

/** A reply's content for calls.jsonl: text kept whole, images as their type and size. */
export function contentRecord(content = []) {
  return content.map((c) => (c.type === "image" ? { type: "image", mimeType: c.mimeType, bytes: Math.round((c.data?.length ?? 0) * 0.75) } : c));
}

/** The serial of CodeDroid phone [id] on this computer's adb, or null. */
export async function findSerial(adb, id) {
  let serials = [];
  try {
    serials = parseDevices(await adb(["devices"], { timeout: 10_000 })).filter(([, s]) => s === "device").map(([s]) => s);
  } catch {
    return null;
  }
  for (const serial of serials) {
    if ((await probe(adb, serial).catch(() => null))?.id === id) return serial;
  }
  return null;
}

/** The phone's state, as phone.txt shows it. */
export async function phoneState(adb, serial) {
  return (await adb(["shell", PHONE_STATE], { serial, timeout: 20_000 })).trim();
}

export const pidIn = (state) => state.match(/^codedroid pid: (\d*)/m)?.[1] || null;

/** Logcat of every buffer but events, streamed to [file] from now until stop(). */
export class Logcat {
  static async start(adb, serial, file) {
    const phoneNow = Number((await adb(["shell", "date +%s.%N"], { serial })).trim());
    const uid = (await adb(["shell", `pm list packages -U ${APP}`], { serial })).match(/uid:(\d+)/)?.[1] ?? null;
    const out = fs.openSync(file, "w");
    const child = spawn(process.env.ADB || "adb", ["-s", serial, "logcat", "-v", "epoch", "-v", "uid", "-b", "main", "-b", "system", "-b", "crash", "-T", phoneNow.toFixed(3)], {
      stdio: ["ignore", out, "ignore"],
    });
    fs.closeSync(out);
    return new Logcat({ serial, file, child, uid, skew: phoneNow - Date.now() / 1000 });
  }

  constructor({ serial, file, child, uid, skew }) {
    Object.assign(this, { serial, file, child, uid, skew });
  }

  async stop() {
    if (this.child.exitCode !== null) return;
    const exited = new Promise((resolve) => this.child.once("exit", resolve));
    this.child.kill();
    await exited;
  }

  lines() {
    return fs.readFileSync(this.file, "utf8").split("\n");
  }

  /** Lines from host time [fromMs] to [toMs], give or take MARGIN_S, in the phone's clock. */
  window(fromMs, toMs) {
    const from = fromMs / 1000 + this.skew - MARGIN_S;
    const to = toMs / 1000 + this.skew + MARGIN_S;
    return this.lines().filter((l) => {
      const at = Number(l.match(LINE)?.[1]);
      return at >= from && at <= to;
    });
  }

  ofApp(lines) {
    return lines.filter((l) => l.match(LINE)?.[2] === this.uid);
  }

  /** Crashes and ANRs, each with the 40 lines that follow it (a Java stack). */
  crashes() {
    const lines = this.lines();
    const kept = new Set();
    lines.forEach((l, i) => {
      if (CRASH.test(l)) for (let j = i; j < Math.min(i + 40, lines.length); j++) kept.add(j);
    });
    return [...kept].sort((a, b) => a - b).map((i) => lines[i]);
  }
}

export function gitDescription(cwd) {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8" }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" }).trim();
    return dirty ? `${sha} with uncommitted changes` : sha;
  } catch {
    return "unknown";
  }
}

/** TRIAGE.md: the run, its failures, and how to work through them. */
export function triage({ meta, results, failures, rerun }) {
  const count = (o) => results.filter((r) => r.outcome === o).length;
  const lines = [
    `# Live run ${meta.started}: ${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped`,
    "",
    `- Phone: ${meta.model ?? "?"} (${meta.deviceId ?? "?"}), Android ${meta.android ?? "?"}, CodeDroid ${meta.appVersion ?? "?"}`,
    `- Tools reached the phone over: ${meta.transport ?? "unknown"}`,
    `- Daemon: this checkout at ${meta.git}, @codedroid/mcp ${meta.version}`,
    `- Command: \`${meta.command}\``,
    `- Logcat: ${meta.logcat}`,
  ];
  if (meta.stopped) lines.push(`- **The run stopped early**: ${meta.stopped}`);
  if (meta.pidStart && meta.pidEnd && meta.pidStart !== meta.pidEnd) {
    lines.push(`- **CodeDroid's process changed during the run (pid ${meta.pidStart} to ${meta.pidEnd})**: it crashed or was killed. See crashes.txt.`);
  }
  lines.push("");
  if (!failures.length) {
    lines.push("No failures.", "");
  } else {
    lines.push("## Failures", "", "| Check | Error | Evidence |", "| --- | --- | --- |");
    for (const f of failures) lines.push(`| ${f.tool}: ${f.what} | ${f.detail.split("\n")[0].slice(0, 160).replace(/\|/g, "\\|")} | [${f.id}/](failures/${f.id}/) |`);
    lines.push("", `Rerun only these: \`${rerun}\``, "");
  }
  lines.push(
    "## Files",
    "",
    "- `report.txt`: the run's printed report. `summary.json`: the same, with timings and this header.",
    "- `calls.jsonl`: every tool call in order: check, tool, arguments, full reply text, isError, ms.",
    "- `daemon.log`: the bridge: phone connections, relay reconnects, sessions, errors.",
    "- `logcat.txt`: the phone's whole logcat for the run (`-v epoch -v uid`). `codedroid.txt`: CodeDroid's lines only. `crashes.txt`: crashes and ANRs with their stacks.",
    "- `phone-start.txt`, `phone-end.txt`: build, CodeDroid's version, pid, accessibility, window in front.",
    "- `failures/<n>-<tool>/`: `failure.md`, the check's `calls.jsonl`, `screen.txt` and `screen.jpg` right after it failed, and its window of `logcat.txt` and `codedroid.txt` (3 s each side).",
    "",
    "## Triage each failure",
    "",
    "1. `failure.md`, then the check's `calls.jsonl`: what was called, with what, and what came back.",
    "2. `screen.txt` and `screen.jpg`: was the phone where the check expected? A dialog, another language, a different Settings layout or a slow phone is a **test** or **environment** problem.",
    "3. The window's `codedroid.txt`, and `crashes.txt`: an exception, a crash or an ANR in CodeDroid is an **app** bug (CodeDroid-app).",
    "4. `daemon.log` around the same time: a transport error, a reconnect, or a reply the daemon changed or lost is an **MCP** bug (`src/`).",
    "5. The window's `logcat.txt`: system causes, such as accessibility switched off, the process killed, a permission prompt.",
    "",
    "Name each failure app bug, MCP bug, test bug or environment, with the line of evidence that shows it. Fix MCP and test bugs here and rerun with `--only` until they pass, then run the whole suite once more. Report app bugs with their evidence rather than working around them in the test.",
    "",
  );
  return lines.join("\n");
}
