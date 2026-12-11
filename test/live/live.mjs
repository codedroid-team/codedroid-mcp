/**
 * Every tool, end to end, on a real phone: a daemon from this checkout (your real sign-in and
 * pairings), an MCP client, and the phone. Not part of npm test: it needs an unlocked phone.
 * `npm run test:live` alone picks the phone and the links; USAGE has the flags.
 *
 * It works in Settings and on the home screen, sets the clipboard and puts it back, and opens
 * https://example.com. It writes nothing to the account: SKIPPED says what it leaves out and why.
 * A phone tool this phone's CodeDroid does not list (an older CodeDroid) is skipped, saying so.
 * test/tools-doc.test.mjs checks that COVERED and SKIPPED name every tool there is.
 *
 * Every run leaves its evidence, TRIAGE.md first, for an agent to work out each failure from
 * (evidence.mjs).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../../src/daemon.js";
import { daemonTransport } from "../../src/daemon-transport.js";
import { adbRunner } from "../../src/phone-setup.js";
import { VERSION } from "../../src/version.js";
import { contentRecord, Evidence, findSerial, gitDescription, Logcat, phoneState, pidIn, triage } from "./evidence.mjs";

export const COVERED = [
  "codedroid_devices", "codedroid_status", "claim_device", "device_info", "list_apps", "press_key", "open_app",
  "wait_for", "get_screen", "take_screenshot", "scroll_until", "tap", "swipe", "long_press", "type_text",
  "dismiss_keyboard", "clipboard", "notifications", "open_url", "alert", "batch", "record_start", "record_stop",
  "run_flow", "screencast", "adb", "install_apk", "run_task", "get_task", "answer_task", "cancel_task", "release_device",
];
export const SKIPPED = {
  save_tests: "creates test skills in the signed-in account",
  save_e2e_tests: "creates test skills in the signed-in account",
  codedroid_setup_phone: "installs, turns on and signs in CodeDroid: run setup by hand",
};
/** Run only with a flag, or on a phone on adb. */
const OPTIONAL = { run_task: "--task", get_task: "--task", answer_task: "--task", cancel_task: "--task", install_apk: "--apk", adb: "a phone on adb" };
/** Checked on every run, --only or not: the run cannot start or end without them. */
const ALWAYS = ["codedroid_devices", "codedroid_status", "claim_device", "device_info", "release_device"];
/** Tools whose checks depend on each other: --only one takes them all. */
const GROUPS = [
  ["record_start", "record_stop", "run_flow"],
  ["run_task", "get_task", "answer_task", "cancel_task"],
];
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RUNS = path.join(ROOT, "test", "live", "runs");
const USAGE = `usage: npm run test:live -- [<device>] [--adb | --relay] [--task] [--apk=<path>] [--only=<tools>] [--serial=<adb serial>] [--out=<dir>]

<device>   the phone: its id, or part of its model. Left out: the one phone ready, or it asks which.
--adb      only over this computer's adb (the phone must be on USB or Wireless debugging)
--relay    only through CodeDroid's relay: no adb link, no adb tool
           With neither, a phone on adb gets a pass over adb and then one through the relay; any
           other phone, one through the relay.
--task     also run_task, get_task, answer_task and cancel_task (uses CodeDroid credits)
--apk      also install_apk with this file
--only     just these tools (comma-separated), with the checks every run needs
--serial   the phone's adb serial for logcat, when it cannot be found by its CodeDroid id
--out      where the evidence goes (default test/live/runs/<time>/<adb|relay>)`;

const SETTINGS = "com.android.settings";
/** On Settings' first page on every phone, and opens a page of its own. */
const SETTINGS_ITEM = "Apps";
const results = [];
/** The tools --only picked, with ALWAYS and their GROUPS; null for all. */
let only = null;
/** The check running now, as calls.jsonl names it. */
let current = null;
/** Called with a failed check's result, to keep the phone's screen. */
let onFailure = async () => {};

/** Runs one check of [tool]; a failure is recorded and the run goes on. */
async function check(tool, what, fn) {
  if (only && !only.has(tool)) return;
  const id = `${String(results.length + 1).padStart(2, "0")}-${tool}`;
  current = id;
  const started = Date.now();
  let result;
  try {
    // A check that returns a string was skipped, for that reason.
    const skipped = await fn();
    const reason = typeof skipped === "string" ? skipped : "";
    result = { id, tool, what, outcome: reason ? "skip" : "pass", detail: reason, started, ms: Date.now() - started };
  } catch (e) {
    result = { id, tool, what, outcome: "fail", detail: e.message, started, ms: Date.now() - started };
  }
  results.push(result);
  if (result.outcome === "fail") await onFailure(result).catch(() => {});
  current = null;
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    // The last line of an acting tool's reply is its JSON.
    try {
      return JSON.parse(text.split("\n").at(-1));
    } catch {
      return null;
    }
  }
}

/** Prints the report, and returns it. */
function report() {
  const lines = [];
  const width = Math.max(0, ...results.map((r) => `${r.tool}: ${r.what}`.length));
  for (const r of results) {
    const mark = { pass: "PASS", fail: "FAIL", skip: "SKIP" }[r.outcome];
    lines.push(`${mark}  ${`${r.tool}: ${r.what}`.padEnd(width)}  ${String(r.ms).padStart(6)} ms  ${r.detail.split("\n")[0].slice(0, 160)}`);
  }
  for (const [tool, reason] of Object.entries(SKIPPED)) if (!only || only.has(tool)) lines.push(`SKIP  ${tool}: ${reason}`);
  const count = (o) => results.filter((r) => r.outcome === o).length;
  lines.push("", `${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped`);
  const text = lines.join("\n");
  console.log(text);
  return text;
}

/** Polls [name] while its reply says it is still going, for at most [limitMs]. */
async function untilDone(call, name, args, still, limitMs) {
  const deadline = Date.now() + limitMs;
  let reply = await call(name, args, limitMs);
  while (still.test(reply.text)) {
    if (Date.now() > deadline) throw new Error(`${name} still running after ${limitMs / 1000} s: ${reply.text.slice(0, 200)}`);
    reply = await call(name, args, limitMs);
  }
  return reply;
}

/** A phone as codedroid_devices lists it, for a person choosing one. */
const describe = (d) => `${d.model} (${d.id}), ${d.adb ? `on this computer's adb (${d.adb})` : "through CodeDroid's relay"}`;

/** The phones as codedroid_devices lists them, from a daemon with the adb link on, so `adb` says which are on USB. */
async function listPhones() {
  const daemon = await startDaemon({ port: 0 });
  const client = new Client({ name: "codedroid-live-test", version: "0" });
  try {
    await client.connect(daemonTransport(daemon.port, daemon.authToken));
    const result = await client.callTool({ name: "codedroid_devices", arguments: {} });
    const text = result.content?.find((c) => c.type === "text")?.text ?? "";
    const json = parse(text);
    if (result.isError || !json?.devices) throw new Error(`codedroid_devices failed: ${text.slice(0, 300)}`);
    return json;
  } finally {
    await client.close().catch(() => {});
    await daemon.close();
  }
}

/**
 * The phone to test: [wanted] (an id, or part of a model) among the connected, available phones, or
 * with none named, the only one. Several: asks in a terminal, the phones on adb first; else fails
 * naming them.
 */
async function choosePhone(wanted) {
  const { devices, problem } = await listPhones();
  const ready = devices
    // An older CodeDroid says "online" rather than "available".
    .filter((d) => d.state === "connected" && d.status !== "in_use" && d.status !== "offline")
    .filter((d) => !wanted || d.id === wanted || d.model?.toLowerCase().includes(wanted.toLowerCase()))
    .sort((a, b) => Number(!!b.adb) - Number(!!a.adb));
  if (ready.length === 1) return ready[0];
  if (!ready.length) {
    const listed = devices.map((d) => `  ${d.model} (${d.id}): ${d.status}${d.lease ? ` ${JSON.stringify(d.lease)}` : ""}${d.problem ? `, ${d.problem}` : ""}`);
    throw new Error(
      `No ${wanted ? `phone matching "${wanted}" is` : "phone is"} connected and available.${problem ? ` ${problem}` : ""}` +
        (listed.length ? `\nPhones:\n${listed.join("\n")}` : "") +
        "\nOpen CodeDroid on the phone, signed in and online, and run again.",
    );
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(`Several phones are ready: name one.\n${ready.map((d) => `  npm run test:live -- ${d.id}   # ${describe(d)}`).join("\n")}`);
  }
  console.log("Phones ready:");
  ready.forEach((d, i) => console.log(`  ${i + 1}) ${describe(d)}`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question("Which phone? [1] ")).trim();
    const n = answer ? Number(answer) : 1;
    if (!Number.isInteger(n) || n < 1 || n > ready.length) throw new Error(`No phone ${answer}: pick 1 to ${ready.length}.`);
    return ready[n - 1];
  } finally {
    rl.close();
  }
}

/**
 * Picks the phone and the links, and runs a pass of every check over each link: over adb and then
 * through the relay when the phone is on this computer's adb, else through the relay. Returns the
 * exit code.
 */
async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (args.includes("--adb") && args.includes("--relay")) throw new Error(`--adb or --relay, not both.\n${USAGE}`);
  const forced = args.includes("--relay") ? "relay" : args.includes("--adb") ? "adb" : null;
  if (flag("only")) {
    const asked = flag("only").split(",").map((t) => t.trim()).filter(Boolean);
    const unknown = asked.filter((t) => !COVERED.includes(t) && !(t in SKIPPED));
    if (unknown.length) throw new Error(`--only: no check for ${unknown.join(", ")}. Tools: ${COVERED.join(", ")}`);
    only = new Set([...ALWAYS, ...asked]);
    for (const group of GROUPS) if (group.some((t) => only.has(t))) group.forEach((t) => only.add(t));
  }

  const phone = await choosePhone(args.find((a) => !a.startsWith("-")));
  if (forced === "adb" && !phone.adb) throw new Error(`--adb, yet ${describe(phone)}: connect it over USB or Wireless debugging, or leave out --adb.`);
  const links = forced ? [forced] : phone.adb ? ["adb", "relay"] : ["relay"];
  console.log(`Testing ${describe(phone)}, over ${links.join(", then ")}.`);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const base = flag("out") ? path.resolve(flag("out")) : path.join(RUNS, stamp);
  // A pass's command: this phone and link, with the other flags as given; its rerun swaps --only.
  const kept = args.filter((a) => a.startsWith("--") && !["--adb", "--relay"].includes(a) && !a.startsWith("--out="));
  const withoutOnly = kept.filter((a) => !a.startsWith("--only="));
  const passes = [];
  for (const link of links) {
    console.log(`\n== ${link === "adb" ? "Over this computer's adb" : "Through CodeDroid's relay"} ==\n`);
    passes.push(
      await runPass({
        device: phone.id,
        link,
        withTask: args.includes("--task"),
        apk: flag("apk"),
        serial: flag("serial") ?? phone.adb ?? null,
        outDir: path.join(base, link),
        command: ["npm run test:live --", phone.id, `--${link}`, ...kept].join(" "),
        rerunBase: ["npm run test:live --", phone.id, `--${link}`, ...withoutOnly].join(" "),
      }),
    );
  }
  if (path.dirname(base) === RUNS) {
    fs.rmSync(path.join(RUNS, "latest"), { force: true });
    fs.symlinkSync(path.basename(base), path.join(RUNS, "latest"));
  }
  console.log("");
  for (const p of passes) console.log(`${p.link.padEnd(5)}  ${p.counts}  ${path.relative(process.cwd(), p.outDir)}/TRIAGE.md`);
  return passes.some((p) => p.failed) ? 1 : 0;
}

/** One pass of every check over [link], with its evidence in [outDir]. */
async function runPass({ device, link, withTask, apk, serial: givenSerial, outDir, command, rerunBase }) {
  results.length = 0;
  const relay = link === "relay";
  const startedAt = new Date();
  const evidence = new Evidence(outDir);
  const meta = {
    started: startedAt.toISOString(),
    command,
    git: gitDescription(ROOT),
    version: VERSION,
    logcat: "not read",
  };
  const adb = adbRunner();
  let logcat = null;
  let serial = givenSerial;

  const daemon = await startDaemon({ port: 0, enableAdbTool: !relay, log: evidence.daemonLog });
  const client = new Client({ name: "codedroid-live-test", version: "0" });
  await client.connect(daemonTransport(daemon.port, daemon.authToken));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "codedroid-live-"));

  /** {result, text, json} of a tool call on [device]; each is written to calls.jsonl. */
  const call = async (name, args = {}, timeout = 90_000) => {
    const at = Date.now();
    const record = { check: current, tool: name, args, at: new Date(at).toISOString() };
    try {
      const result = await client.callTool({ name, arguments: { device, ...args } }, undefined, { timeout });
      const text = result.content?.find((c) => c.type === "text")?.text ?? "";
      evidence.append("calls.jsonl", JSON.stringify({ ...record, ms: Date.now() - at, isError: !!result.isError, text, content: contentRecord(result.content).filter((c) => c.type !== "text") }));
      return { result, text, json: parse(text) };
    } catch (e) {
      evidence.append("calls.jsonl", JSON.stringify({ ...record, ms: Date.now() - at, thrown: e.message }));
      throw e;
    }
  };
  /** The screen right after a check failed: kept in its folder, with its calls. */
  onFailure = async (failed) => {
    const dir = path.join("failures", failed.id);
    current = `${failed.id} (screen after the failure)`;
    const screen = await call("get_screen", {}, 15_000).catch((e) => ({ text: `get_screen failed: ${e.message}` }));
    evidence.write(path.join(dir, "screen.txt"), screen.text);
    const shot = await call("take_screenshot", {}, 15_000).catch(() => null);
    const image = shot?.result?.content?.find((c) => c.type === "image");
    if (image) evidence.write(path.join(dir, "screen.jpg"), Buffer.from(image.data, "base64"));
  };
  /** A call that must succeed. */
  const ok = async (name, args, timeout) => {
    const reply = await call(name, args, timeout);
    expect(!reply.result.isError && reply.json?.success !== false, `${name} failed: ${reply.text.slice(0, 300)}`);
    return reply;
  };
  const home = () => ok("press_key", { key: "home" });
  /**
   * Settings, on its first page. open_app brings back whichever page was left open (Apps, or search,
   * which is another package in Settings' task), so back out of Settings entirely, then open it again.
   */
  const openSettings = async () => {
    let app = (await ok("open_app", { package: SETTINGS })).json?.after?.app;
    let wasSettings = false;
    for (let i = 0; i < 8 && !(wasSettings && app !== SETTINGS); i++) {
      wasSettings = app === SETTINGS;
      app = (await ok("press_key", { key: "back" })).json?.after?.app;
    }
    expect(app && app !== SETTINGS, `back did not leave Settings (in front: ${app ?? "unknown"})`);
    await ok("open_app", { package: SETTINGS });
    expect((await ok("wait_for", { package: SETTINGS })).json?.met === true, "Settings did not come to the front");
  };

  const tools = new Set((await client.listTools()).tools.map((t) => t.name));
  /** A check of a tool this phone lists; one it does not is skipped, saying so. */
  const phoneCheck = (tool, what, fn) =>
    check(tool, what, () => (tools.has(tool) ? fn() : `not in tools/list: CodeDroid ${info?.app_version_name ?? ""} on this phone lacks it`));
  let info = null;
  try {
    let phone = null;
    await check("codedroid_devices", "lists the phone, connected, over the expected link", async () => {
      const { json } = await ok("codedroid_devices");
      const found = json.devices.find((d) => d.id === device);
      expect(found, `${device} is not among ${json.devices.map((d) => `${d.id} (${d.model})`).join(", ")}`);
      expect(found.state === "connected", `${device} is ${found.state}: ${found.problem ?? ""}`);
      phone = found;
      meta.transport = phone.adb ? `this computer's adb (${phone.adb})` : "CodeDroid's relay";
      if (relay) expect(!phone.adb, `--relay, yet the daemon reaches the phone over adb (${phone.adb})`);
      else expect(phone.adb, "--adb, yet the daemon reaches the phone through the relay: is it still on adb?");
    });
    if (!phone) throw new Error("Stopped: the phone is not connected.");
    Object.assign(meta, { deviceId: phone.id, model: phone.model });

    serial ??= await findSerial(adb, phone.id);
    if (serial) {
      try {
        const state = await phoneState(adb, serial);
        evidence.write("phone-start.txt", state);
        meta.pidStart = pidIn(state);
        logcat = await Logcat.start(adb, serial, evidence.path("logcat.txt"));
        meta.logcat = `streamed over adb from ${serial}, out of band${relay ? " (the tools did not use adb)" : ""}`;
      } catch (e) {
        meta.logcat = `could not be read from ${serial}: ${e.message}`;
      }
    } else {
      meta.logcat = "not read: the phone is not on this computer's adb (pass --serial if it is)";
    }
    await check("codedroid_status", "reports the connection", async () => {
      await ok("codedroid_status");
    });
    await check("claim_device", "holds the phone", async () => {
      const { json } = await ok("claim_device", { purpose: "codedroid-mcp live test", idle_minutes: 10 });
      expect(json.claimed === true && json.yours === true, JSON.stringify(json));
    });
    await check("device_info", "model, version, ready and unlocked", async () => {
      info = (await ok("device_info")).json;
      Object.assign(meta, { appVersion: info?.app_version_name, android: info?.os_version });
      for (const key of ["model_name", "os_version", "app_version_name", "screen_resolution"]) expect(info[key], `no ${key}`);
      expect(info.accessibility === true && info.signed_in === true, `not ready: ${JSON.stringify(info)}`);
      expect(info.locked === false, "the phone is locked: unlock it and run again");
    });
    if (info?.locked !== false) throw new Error("Stopped: the phone is not ready to drive.");

    await check("list_apps", "finds Settings", async () => {
      expect((await ok("list_apps", { query: "settings" })).text.includes(SETTINGS), "Settings is not listed");
    });
    await check("press_key", "home", home);
    await check("open_app", "opens Settings", openSettings);
    await check("wait_for", "times out on text that is not there", async () => {
      const { json } = await call("wait_for", { text: "no-such-text-6f1c2b", timeout_ms: 1500 });
      expect(json?.met === false, `met: ${JSON.stringify(json)}`);
    });
    await check("get_screen", "reads Settings", async () => {
      await openSettings();
      const { text } = await ok("get_screen");
      expect(text.startsWith("app: ") && text.includes(SETTINGS), text.slice(0, 200));
      expect(/\[\d+\]/.test(text), "no numbered elements");
    });
    await check("get_screen", "screenshot, interactive_only, diff", async () => {
      const shot = await ok("get_screen", { screenshot: true });
      expect(shot.result.content.some((c) => c.type === "image" && c.mimeType === "image/jpeg"), "no JPEG");
      const interactive = (await ok("get_screen", { interactive_only: true })).text;
      expect(/\[\d+\] .*clickable/.test(interactive), `nothing to act on: ${interactive.slice(0, 200)}`);
      await ok("get_screen");
      const diff = (await ok("get_screen", { diff: true })).text;
      expect(diff.split("\n").length <= 3, `diff of an unchanged screen: ${diff.slice(0, 200)}`);
    });
    await check("take_screenshot", "returns a JPEG", async () => {
      const { result } = await ok("take_screenshot");
      expect(result.content.some((c) => c.type === "image" && c.mimeType === "image/jpeg"), "no JPEG");
    });
    await check("tap", `opens ${SETTINGS_ITEM} by text, and the screen changes`, async () => {
      await openSettings();
      const { json } = await ok("tap", { text: SETTINGS_ITEM });
      expect(json?.after?.screen_changed === true, JSON.stringify(json?.after ?? json));
      await openSettings();
    });
    await check("tap", "refuses a stale node and bad arguments", async () => {
      const stale = await call("tap", { node: 99_999 });
      expect(stale.result.isError && stale.json?.error, `node 99999: ${stale.text.slice(0, 200)}`);
      const bad = await call("tap", {});
      expect(bad.result.isError && bad.json?.error === "bad_args", `no selector: ${bad.text.slice(0, 200)}`);
    });
    await check("swipe", "scrolls Settings", async () => {
      await openSettings();
      const [w, h] = info.screen_resolution.split("x").map(Number);
      await ok("swipe", { x1: Math.round(w / 2), y1: Math.round(h * 0.7), x2: Math.round(w / 2), y2: Math.round(h * 0.3) });
    });
    await phoneCheck("scroll_until", "finds About", async () => {
      const { json } = await ok("scroll_until", { text: "About", max_swipes: 15 });
      expect(json?.found === true, JSON.stringify(json));
    });
    await check("long_press", "on a point", async () => {
      const [w, h] = info.screen_resolution.split("x").map(Number);
      await ok("long_press", { x: Math.round(w / 2), y: Math.round(h / 2), duration_ms: 600 });
      await ok("press_key", { key: "back" });
    });
    await check("type_text", "types into Settings search", async () => {
      await openSettings();
      const field = await call("tap", { text: "Search settings" });
      if (field.result.isError) return `no "Search settings" field here (${field.json?.error})`;
      await ok("type_text", { text: "wifi" });
      expect((await ok("wait_for", { text: "wifi", timeout_ms: 5000 })).json?.met === true, "typed text not on screen");
    });
    await phoneCheck("dismiss_keyboard", "hides the keyboard", async () => {
      await ok("dismiss_keyboard");
    });
    await check("clipboard", "sets, reads back, restores", async () => {
      // An empty clipboard reads as an error: then there is nothing to put back.
      const before = await call("clipboard");
      const value = `codedroid-live-${Date.now()}`;
      await ok("clipboard", { text: value });
      expect((await ok("clipboard")).text.includes(value), "the clipboard does not read back what was set");
      const old = before.result.isError ? null : before.json?.text;
      if (typeof old === "string" && old) await ok("clipboard", { text: old });
    });
    await home();
    await phoneCheck("notifications", "reads the shade", async () => {
      await ok("notifications");
    });
    await phoneCheck("open_url", "opens a web page", async () => {
      await ok("open_url", { url: "https://example.com" });
      await home();
    });
    await phoneCheck("alert", "with no dialog, refuses with a code and a hint", async () => {
      const { result, json } = await call("alert", { action: "dismiss" });
      expect(result.isError && json?.error && json.error !== "bad_args" && json?.hint, JSON.stringify(json));
    });
    await check("batch", "home, Settings, wait for text", async () => {
      await openSettings();
      const { text } = await ok("batch", {
        steps: [
          { tool: "press_key", arguments: { key: "home" } },
          { tool: "open_app", arguments: { package: SETTINGS } },
          { tool: "wait_for", arguments: { text: SETTINGS_ITEM, timeout_ms: 5000 } },
        ],
      });
      expect(!/did not run|failed/i.test(text) && text.includes('"met":true'), text.slice(0, 400));
    });

    const flowFile = path.join(work, "settings-item.yaml");
    await check("record_start", "records open Settings, tap an item, back", async () => {
      await openSettings();
      await home();
      await ok("record_start", { name: `live test: Settings > ${SETTINGS_ITEM}` });
      await ok("open_app", { package: SETTINGS });
      await ok("tap", { text: SETTINGS_ITEM });
      await ok("press_key", { key: "back" });
    });
    await check("record_stop", "writes a Maestro flow", async () => {
      const { text } = await ok("record_stop", { save_to: flowFile });
      expect(fs.existsSync(flowFile), text.slice(0, 300));
      const flow = fs.readFileSync(flowFile, "utf8");
      expect(flow.includes("launchApp") && flow.includes(SETTINGS_ITEM), `the flow lacks launchApp or the tap:\n${flow}`);
    });
    await check("run_flow", "replays the recorded flow", async () => {
      await home();
      const reply = await untilDone(call, "run_flow", { path: flowFile }, /^Running|still running/i, 300_000);
      expect(!reply.result.isError && reply.text.startsWith("Passed"), reply.text.slice(0, 400));
    });

    await check("screencast", "start, frames arrive, stop", async () => {
      const started = await ok("screencast", { action: "start" }, 120_000);
      expect(/http:\/\/127\.0\.0\.1:\d+\/cast\//.test(started.text), started.text.slice(0, 300));
      try {
        let frames = 0;
        for (let i = 0; i < 20 && !frames; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          frames = (await ok("screencast", { action: "status" })).json?.casts?.[0]?.frames ?? 0;
        }
        expect(frames > 0, "no frames within 20 s");
      } finally {
        await call("screencast", { action: "stop" });
      }
    });

    await check("adb", "reads the phone's model", async () => {
      if (!tools.has("adb")) return "adb tool off (--relay)";
      const { result, text } = await call("adb", { command: "shell getprop ro.product.model" });
      if (result.isError) return `not on this computer's adb: ${text.split("\n")[0]}`;
      expect(text.trim().length > 0, "no model");
    });
    await check("install_apk", "installs the given APK", async () => {
      if (!apk) return "pass --apk=<path>";
      const file = path.resolve(apk);
      const reply = await untilDone(call, "install_apk", { path: file }, /still working/i, 600_000);
      expect(!reply.result.isError, reply.text.slice(0, 300));
    });

    let task = null;
    await check("run_task", "starts a task", async () => {
      if (!withTask) return "pass --task";
      task = (await ok("run_task", { goal: "Open the Settings app, then stop." })).json?.task_id;
      expect(task, "no task_id");
    });
    await check("get_task", "reports the task", async () => {
      if (!task) return "no task";
      const { json } = await ok("get_task", { task_id: task, wait_s: 5 });
      expect(json?.status, JSON.stringify(json));
    });
    await check("answer_task", "accepts an answer, or refuses with a code", async () => {
      if (!task) return "no task";
      const { result, json } = await call("answer_task", { task_id: task, text: "Go on." });
      expect(!result.isError || json?.error, JSON.stringify(json));
    });
    await check("cancel_task", "stops the task", async () => {
      if (!task) return "no task";
      const { json } = await call("cancel_task", { task_id: task });
      expect(json?.cancelled === true || json?.error, JSON.stringify(json));
    });
  } catch (e) {
    meta.stopped = e.message;
    console.error(e.message);
  } finally {
    await check("release_device", "lets the phone go", async () => {
      await home().catch(() => {});
      expect((await ok("release_device")).json?.released === true, "not released");
    });
    await client.close().catch(() => {});
    await daemon.close();
    fs.rmSync(work, { recursive: true, force: true });

    // Every tool this suite covers was called, and the daemon offers no tool it does not know about.
    const called = new Set(results.map((r) => r.tool));
    for (const tool of COVERED) {
      if (!called.has(tool) && !OPTIONAL[tool] && (!only || only.has(tool))) results.push({ id: "-", tool, what: "not exercised", outcome: "fail", detail: "the run stopped before it", ms: 0 });
    }
    for (const tool of tools) {
      if (!COVERED.includes(tool) && !(tool in SKIPPED)) results.push({ id: "-", tool, what: "not in this suite", outcome: "fail", detail: "add a check, or a reason in SKIPPED", ms: 0 });
    }
    return await finish({ evidence, meta, logcat, adb, serial, link, outDir, rerunBase });
  }
}

/** Writes the evidence: logcat and its windows, the report, summary.json and TRIAGE.md. */
async function finish({ evidence, meta, logcat, adb, serial, link, outDir, rerunBase }) {
  if (logcat) {
    await logcat.stop();
    evidence.write("codedroid.txt", logcat.ofApp(logcat.lines()).join("\n"));
    evidence.write("crashes.txt", logcat.crashes().join("\n") || "No crashes or ANRs.");
    const state = await phoneState(adb, serial).catch((e) => `could not be read: ${e.message}`);
    evidence.write("phone-end.txt", state);
    meta.pidEnd = pidIn(state);
  }
  const failures = results.filter((r) => r.outcome === "fail" && r.id !== "-");
  const calls = fs.existsSync(evidence.path("calls.jsonl")) ? fs.readFileSync(evidence.path("calls.jsonl"), "utf8").split("\n").filter(Boolean) : [];
  for (const f of failures) {
    const dir = path.join("failures", f.id);
    evidence.write(path.join(dir, "calls.jsonl"), calls.filter((l) => JSON.parse(l).check?.startsWith(f.id)).join("\n"));
    evidence.write(path.join(dir, "failure.md"), `# ${f.tool}: ${f.what}\n\nFailed after ${f.ms} ms, at ${new Date(f.started).toISOString()}.\n\n\`\`\`\n${f.detail}\n\`\`\`\n`);
    if (logcat) {
      const window = logcat.window(f.started, f.started + f.ms);
      evidence.write(path.join(dir, "logcat.txt"), window.join("\n"));
      evidence.write(path.join(dir, "codedroid.txt"), logcat.ofApp(window).join("\n"));
    }
  }
  const failed = [...new Set(results.filter((r) => r.outcome === "fail").map((r) => r.tool))];
  const rerun = `${rerunBase} --only=${failed.join(",")}`;
  evidence.write("report.txt", report());
  evidence.write("summary.json", JSON.stringify({ ...meta, results }, null, 2));
  evidence.write("TRIAGE.md", triage({ meta, results, failures, rerun }));
  const count = (o) => results.filter((r) => r.outcome === o).length;
  return { link, outDir, failed: failed.length > 0, counts: `${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped` };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      if (results.length) report();
      console.error(e.message);
      process.exit(1);
    },
  );
}
