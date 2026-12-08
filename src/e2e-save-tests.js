// save_e2e_tests: an e2e suite's phone cases, sent to the phone's save_tests tool as private test skills.
import os from "node:os";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { confinedFile } from "./adb-tool.js";
import { linesOf, readE2e } from "./e2e-model.js";
import { textOf } from "./flow.js";
import { DEVICE_SCHEMA } from "./phones.js";

const PER_CALL = 20;
// The fields a skill is built from (Preconditions: is Start:'s current name), and every other field the e2e model reads, which ends one.
const FIELD = /^(Preconditions|Start|Steps|Expected|Cleanup):\s*(.*)$/;
const OTHER_FIELD = /^(Feature|Covers|Tier|Depth|Needs|Run mode|Why manual|Retired|Changes|Baseline|Fail if|Inconclusive if|Cleanup check):/;
const MAX = { prompt: 10_000, expected: 2_000, expectedLines: 20 };
const CALL_TIMEOUT_MS = 120_000;
const OLD_APP = /No tool named save_tests/;

const cut = (s, n) => Array.from(s).slice(0, n).join("");
// What the phone keeps, as the server does: newline, tab, the joiners, direction marks and soft hyphen of everyday text, and whole subdivision flags.
const KEPT = new Set(["\n", "\t", "\u200c", "\u200d", "\u200e", "\u200f", "\u061c", "\u00ad"]);
const INVISIBLE = /(\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F})|[\p{Cc}\p{Cf}]/gu;
// Control and invisible format characters go first, so removing one cannot join two braces.
const clean = (s) => s.replace(/\r\n?/g, "\n").replace(INVISIBLE, (c, flag) => (flag || KEPT.has(c) ? c : "")).replace(/\{(?=\{)/g, "{ ").replace(/\}(?=\})/g, "} ").trim();
const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const failure = (message) => ({ ...text(message), isError: true });

/** A case's Start, Steps, Expected and Cleanup text, from its lines in TESTCASES.md (the heading line is skipped). A fenced line is never a field, as in the e2e model: it stays in the field it is in. */
function sections(model, tc) {
  const text = model.files["TESTCASES.md"].text;
  const unfenced = new Set(linesOf(text).map((l) => l.n));
  const out = {};
  let key = null;
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (i < tc.lines[0] || i >= tc.lines[1]) continue;
    if (!unfenced.has(i + 1)) { if (key) out[key].push(line); continue; }
    const f = line.match(FIELD);
    if (f) { key = f[1] === "Preconditions" ? "Start" : f[1]; out[key] = [f[2]]; } else if (OTHER_FIELD.test(line)) key = null; else if (key) out[key].push(line);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join("\n")]));
}

/** Why [tc] is not saved, or null. */
function skipReason(model, tc) {
  if (tc.retired !== null) return "retired";
  if (tc.type === "setup") return "setup";
  if (tc.mode !== "phone") return tc.mode === "manual" ? "manual" : "task";
  if (tc.needs.length) return "needs";
  if (tc.verify?.status !== "approved") return "not_approved";
  const block = model.files["TESTCASES.md"].text.split(/\r?\n/).slice(tc.lines[0] - 1, tc.lines[1]).join("\n");
  return /\badb\b/i.test(block) ? "adb" : null;
}

/** The skill for [tc], or null when its text does not fit the phone's limits. */
function build(model, tc, app, date, computer) {
  const s = Object.fromEntries(Object.entries(sections(model, tc)).map(([k, v]) => [k, clean(v)]));
  const expected = (s.Expected ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const feature = model.features.find((f) => f.id === tc.feature)?.name ?? tc.feature;
  const prompt = clean(`You are running a UI test case on ${app.name} (package ${app.package}) on this phone. Do only these steps, tap nothing else, change nothing outside them.
Start: ${s.Start || `Open ${app.name} from the launcher.`}
Steps:
${s.Steps ?? ""}
Expected:
${expected.join("\n")}
Then clean up: ${s.Cleanup || "nothing"}
Check each expected line against what you saw. If any expected line did not hold, the test FAILED: end the task as unsuccessful, not as done. Reply with one line per expected line: PASS or FAIL, with the exact words you saw.`);
  const joined = expected.join("\n");
  if (!expected.length || expected.length > MAX.expectedLines || Array.from(joined).length > MAX.expected || Array.from(prompt).length > MAX.prompt) return null;
  return {
    key: tc.id,
    // Clean the title alone: trimming the whole name would drop the space the phone requires after "<key> ·".
    name: cut(`${tc.id} · ${clean(tc.title) || "Untitled"}`, 100),
    description: cut(clean(`${feature} · ${tc.priority} · Self-judged: the agent that runs it checks the expected lines. Saved by ${computer} from an e2e suite on ${date}.`), 500),
    prompt,
    expected: joined,
  };
}

/** The phone's label for [pkg] from list_apps: one "<label>  <package>" line per app (two spaces). Else the package. */
async function appName(call, pkg) {
  const line = textOf(await call("list_apps", { query: pkg })).split("\n").find((l) => l.endsWith(`  ${pkg}`));
  return line?.slice(0, -pkg.length - 2).trim() || pkg;
}

/** Sends one save_tests call; a transport failure is sent again once (the phone skips keys it already has). */
async function send(call, args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return { result: await call("save_tests", args), retried: attempt > 0 };
    } catch (e) {
      if (attempt) throw e;
    }
  }
}

export async function saveE2eTests({ dir, package: pkg, app_name, device } = {}, { phones, cwd = null, meta, now = new Date(), computer = os.hostname() }) {
  if (!dir || !pkg) return failure("save_e2e_tests: dir and package are required.");
  if (device === "any") return failure("save_e2e_tests: name one phone: device \"any\" is not allowed.");
  let model;
  try {
    model = readE2e(confinedFile(dir, cwd, "save_e2e_tests", "dir"));
  } catch (e) {
    return failure(e.message);
  }
  if (!model.files["TESTCASES.md"]) return failure(`save_e2e_tests: ${dir} has no TESTCASES.md.`);
  const skipped = [];
  const eligible = [];
  for (const tc of model.cases) {
    const reason = skipReason(model, tc);
    if (reason) skipped.push({ key: tc.id, reason }); else eligible.push(tc);
  }
  const total = { created: 0, skipped_existing: [], skipped, failed: [] };
  const date = now.toISOString().slice(0, 10);
  let app = null;
  let stop = null;
  const maybeSaved = [];
  if (eligible.length) {
    try {
      await (async () => {
        const call = async (name, args) => phones.request({ method: "tools/call", params: { name, arguments: { ...args, device }, ...(meta ? { _meta: meta } : {}) } }, CallToolResultSchema, { timeout: CALL_TIMEOUT_MS });
        app = { package: pkg, name: cut(clean(app_name || (await appName(call, pkg))), 40) || pkg };
        const tests = [];
        for (const tc of eligible) {
          const t = build(model, tc, app, date, computer);
          if (t) tests.push(t); else skipped.push({ key: tc.id, reason: "over_limit" });
        }
        for (let i = 0; i < tests.length && !stop; i += PER_CALL) {
          const { result, retried } = await send(call, { app, source: `e2e suite from ${computer} on ${date}`, tests: tests.slice(i, i + PER_CALL) });
          const body = textOf(result);
          if (result.isError) {
            let refusal = {};
            try { refusal = JSON.parse(body); } catch { /* plain text */ }
            stop = OLD_APP.test(body) ? "CodeDroid on this phone is too old to save tests. Update CodeDroid on the phone, then call save_e2e_tests again." : `The phone refused: ${refusal.message ?? body}`;
            break;
          }
          const r = JSON.parse(body);
          total.created += r.created.length;
          total.skipped_existing.push(...r.skipped_existing);
          // The phone may have saved the batch before its reply was lost: the retry then finds those keys.
          if (retried) maybeSaved.push(...r.skipped_existing);
          total.failed.push(...r.failed);
        }
      })();
    } catch (e) {
      stop = `save_e2e_tests: ${e.message}`;
    }
  }
  const lost = maybeSaved.length ? `\n\nThe first try's reply was lost: ${maybeSaved.join(", ")} may have been saved by it, not before.` : "";
  const where = app && (total.created || maybeSaved.length) ? `\n\nFind them in My skills > "${app.name} testing". Run one with Use Skill, then send.` : "";
  const body = `${JSON.stringify(total, null, 2)}${stop ? `\n\nStopped: ${stop}` : ""}${lost}${where}`;
  return stop ? failure(body) : text(body);
}

export const saveE2eTestsTool = ({ phones, cwd }) => ({
  definition: {
    name: "save_e2e_tests",
    title: "Save e2e test cases to the phone",
    description:
      "Save an app-e2e suite's approved phone test cases to the phone as private test skills (one per case), to run from the phone alone with Use Skill. Only cases with Run mode phone, approved by the verifier, with no Needs: and no adb are saved; the reply lists every other case with its reason. Create-only: a case already on the phone is skipped, not updated.",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "The e2e folder (relative to the project, or absolute)." },
        package: { type: "string", description: "The app's package name." },
        app_name: { type: "string", description: "The app's name for the skill group (default: its launcher label on the phone)." },
        device: DEVICE_SCHEMA,
      },
      required: ["dir", "package"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  handler: (args = {}, { meta } = {}) => saveE2eTests(args, { phones, cwd, meta }),
});
