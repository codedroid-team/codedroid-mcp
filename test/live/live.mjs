/**
 * Every tool, end to end, on a real phone: a daemon from this checkout (your real sign-in and
 * pairings), an MCP client, and the phone. Not part of npm test: it needs an unlocked phone.
 *
 *   npm run test:live -- <device> [--relay] [--task] [--apk=<path>]
 *
 * <device>   the phone, as codedroid_devices names it (id or model)
 * --relay    through CodeDroid only: no adb link, no adb tool, screencast through CodeDroid
 * --task     also run_task, get_task, answer_task and cancel_task (uses CodeDroid credits)
 * --apk      also install_apk with this file
 *
 * It works in Settings and on the home screen, sets the clipboard and puts it back, and opens
 * https://example.com. It writes nothing to the account: SKIPPED says what it leaves out and why.
 * A phone tool this phone's CodeDroid does not list (an older CodeDroid) is skipped, saying so.
 * test/tools-doc.test.mjs checks that COVERED and SKIPPED name every tool there is.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../../src/daemon.js";
import { daemonTransport } from "../../src/daemon-transport.js";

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

const SETTINGS = "com.android.settings";
/** On Settings' first page on every phone, and opens a page of its own. */
const SETTINGS_ITEM = "Apps";
const results = [];

/** Runs one check of [tool]; a failure is recorded and the run goes on. */
async function check(tool, what, fn) {
  const started = Date.now();
  try {
    // A check that returns a string was skipped, for that reason.
    const skipped = await fn();
    const reason = typeof skipped === "string" ? skipped : "";
    results.push({ tool, what, outcome: reason ? "skip" : "pass", detail: reason, ms: Date.now() - started });
  } catch (e) {
    results.push({ tool, what, outcome: "fail", detail: e.message, ms: Date.now() - started });
  }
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

function report() {
  const width = Math.max(...results.map((r) => `${r.tool}: ${r.what}`.length));
  for (const r of results) {
    const mark = { pass: "PASS", fail: "FAIL", skip: "SKIP" }[r.outcome];
    console.log(`${mark}  ${`${r.tool}: ${r.what}`.padEnd(width)}  ${String(r.ms).padStart(6)} ms  ${r.detail.split("\n")[0].slice(0, 160)}`);
  }
  for (const [tool, reason] of Object.entries(SKIPPED)) console.log(`SKIP  ${tool}: ${reason}`);
  const count = (o) => results.filter((r) => r.outcome === o).length;
  console.log(`\n${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped`);
}

async function main() {
  const args = process.argv.slice(2);
  const device = args.find((a) => !a.startsWith("--"));
  const relay = args.includes("--relay");
  const withTask = args.includes("--task");
  const apk = args.find((a) => a.startsWith("--apk="))?.slice(6);
  if (!device) {
    console.error("usage: npm run test:live -- <device> [--relay] [--task] [--apk=<path>]");
    process.exit(2);
  }

  const daemon = await startDaemon({ port: 0, enableAdbTool: !relay });
  const client = new Client({ name: "codedroid-live-test", version: "0" });
  await client.connect(daemonTransport(daemon.port, daemon.authToken));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "codedroid-live-"));

  /** {result, text, json} of a tool call on [device]. */
  const call = async (name, args = {}, timeout = 90_000) => {
    const result = await client.callTool({ name, arguments: { device, ...args } }, undefined, { timeout });
    const text = result.content?.find((c) => c.type === "text")?.text ?? "";
    return { result, text, json: parse(text) };
  };
  /** A call that must succeed. */
  const ok = async (name, args, timeout) => {
    const reply = await call(name, args, timeout);
    expect(!reply.result.isError && reply.json?.success !== false, `${name} failed: ${reply.text.slice(0, 300)}`);
    return reply;
  };
  const home = () => ok("press_key", { key: "home" });
  /** Settings, on its first page: open_app brings back whichever of its pages was left open. */
  const openSettings = async () => {
    let { json } = await ok("open_app", { package: SETTINGS });
    for (let i = 0; i < 4 && json?.after?.app !== SETTINGS; i++) ({ json } = await ok("press_key", { key: "back" }));
    expect((await ok("wait_for", { package: SETTINGS })).json?.met === true, "Settings did not come to the front");
  };

  const tools = new Set((await client.listTools()).tools.map((t) => t.name));
  /** A check of a tool this phone lists; one it does not is skipped, saying so. */
  const phoneCheck = (tool, what, fn) =>
    check(tool, what, () => (tools.has(tool) ? fn() : `not in tools/list: CodeDroid ${info?.app_version_name ?? ""} on this phone lacks it`));
  let info = null;
  try {
    await check("codedroid_devices", "lists the phone, connected", async () => {
      const { json } = await ok("codedroid_devices");
      const phone = json.devices.find((d) => d.id === device || d.model?.toLowerCase().includes(device.toLowerCase()));
      expect(phone, `${device} is not among ${json.devices.map((d) => d.id).join(", ")}`);
      expect(phone.state === "connected", `${device} is ${phone.state}: ${phone.problem ?? ""}`);
    });
    await check("codedroid_status", "reports the connection", async () => {
      await ok("codedroid_status");
    });
    await check("claim_device", "holds the phone", async () => {
      const { json } = await ok("claim_device", { purpose: "codedroid-mcp live test", idle_minutes: 10 });
      expect(json.claimed === true && json.yours === true, JSON.stringify(json));
    });
    await check("device_info", "model, version, ready and unlocked", async () => {
      info = (await ok("device_info")).json;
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
      let reply = await call("run_flow", { path: flowFile }, 120_000);
      while (/^Running|still running/i.test(reply.text)) reply = await call("run_flow", { path: flowFile }, 120_000);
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
      let reply = await call("install_apk", { path: file }, 300_000);
      while (/still working/i.test(reply.text)) reply = await call("install_apk", { path: file }, 300_000);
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
  } finally {
    await check("release_device", "lets the phone go", async () => {
      await home().catch(() => {});
      expect((await ok("release_device")).json?.released === true, "not released");
    });
    await client.close().catch(() => {});
    await daemon.close();
    fs.rmSync(work, { recursive: true, force: true });
  }

  // Every tool this suite covers was called, and the daemon offers no tool it does not know about.
  const called = new Set(results.map((r) => r.tool));
  for (const tool of COVERED) {
    if (!called.has(tool) && !OPTIONAL[tool]) results.push({ tool, what: "not exercised", outcome: "fail", detail: "the run stopped before it", ms: 0 });
  }
  for (const tool of tools) {
    if (!COVERED.includes(tool) && !(tool in SKIPPED)) results.push({ tool, what: "not in this suite", outcome: "fail", detail: "add a check, or a reason in SKIPPED", ms: 0 });
  }
  report();
  process.exit(results.some((r) => r.outcome === "fail") ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    report();
    console.error(e.message);
    process.exit(1);
  });
}
