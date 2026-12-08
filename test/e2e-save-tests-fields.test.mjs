/** save_e2e_tests reads a case's fields as the e2e model does, and says when a lost reply leaves what was saved unknown. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveE2eTests } from "../src/e2e-save-tests.js";
import { caseHash } from "../src/e2e-verify.js";
import { readE2e } from "../src/e2e-model.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-save-fields-"));
function suite(name, body) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "TESTCASES.md"), `# Cases\n\n### TC-1 · P1 · Probe\nFeature: F1 · Type: happy\nCovers: R1\nTier: core · Depth: screen\nRun mode: phone\n${body}\n`);
  fs.writeFileSync(path.join(dir, "INVENTORY.md"), "# Inventory\n");
  const h = caseHash(readE2e(dir), "TC-1");
  fs.writeFileSync(path.join(dir, "VERIFY.md"), `| Item | Attempt | Verdict | By | Text | Date | Reason |\n| --- | --- | --- | --- | --- | --- | --- |\n| TC-1 | 1 | approved | independent | ${h} | 2026-11-14 | ok |\n`);
  return dir;
}
async function run(dir) {
  const sent = [];
  const phones = { async request({ params }) {
    if (params.name === "list_apps") return { content: [{ type: "text", text: "" }] };
    sent.push(params.arguments);
    return { content: [{ type: "text", text: JSON.stringify({ created: params.arguments.tests.map((t) => t.key), skipped_existing: [], failed: [] }) }] };
  } };
  const r = await saveE2eTests({ dir, package: "com.x", device: "S" }, { phones, cwd: null, now: new Date("2026-12-01") });
  return { sent, r };
}
const tests = [];
const test = (n, f) => tests.push([n, f]);

test("Preconditions: (the model's current name for Start:) is used as the start", async () => {
  const dir = suite("pre", "Preconditions: signed in with 3 notes.\nSteps:\n1. Tap New.\nExpected: a note is added.");
  const { sent } = await run(dir);
  assert.match(sent[0].tests[0].prompt, /Start: signed in with 3 notes/);
});
test("Fail if: / Baseline: / Changes: lines are not turned into Expected lines", async () => {
  const dir = suite("extra", "Steps:\n1. Tap New.\nExpected: a note is added.\nChanges: nothing\nBaseline: 3 notes\nFail if: the app crashes");
  const { sent } = await run(dir);
  assert.deepEqual(sent[0].tests[0].expected.split("\n"), ["a note is added."]);
});
test("Cleanup check: / Fail if: lines are not folded into Cleanup", async () => {
  const dir = suite("cc", "Steps:\n1. Tap New.\nExpected: ok.\nCleanup: delete it.\nCleanup check: the list is empty.\nFail if: x");
  const { sent } = await run(dir);
  assert.doesNotMatch(sent[0].tests[0].prompt, /Fail if|Cleanup check/);
});
test("a retry after a lost reply says its skipped keys may be ones the first try saved", async () => {
  const dir = suite("retry", "Steps:\n1. Tap.\nExpected: ok.");
  const phones = { n: 0, async request({ params }) {
    if (params.name === "list_apps") return { content: [{ type: "text", text: "" }] };
    if (++this.n === 1) throw new Error("timeout (phone did save)");
    return { content: [{ type: "text", text: JSON.stringify({ created: [], skipped_existing: ["TC-1"], failed: [] }) }] };
  } };
  const r = await saveE2eTests({ dir, package: "com.x", device: "S" }, { phones, cwd: null });
  const body = r.content[0].text;
  assert.ok(!r.isError, body);
  assert.match(body, /first try's reply was lost: TC-1 may have been saved by it/);
  assert.match(body, /Find them in My skills/);
});
test("without a retry, skipped keys carry no such note", async () => {
  const dir = suite("noretry", "Steps:\n1. Tap.\nExpected: ok.");
  const phones = { async request({ params }) {
    if (params.name === "list_apps") return { content: [{ type: "text", text: "" }] };
    return { content: [{ type: "text", text: JSON.stringify({ created: [], skipped_existing: ["TC-1"], failed: [] }) }] };
  } };
  const body = (await saveE2eTests({ dir, package: "com.x", device: "S" }, { phones, cwd: null })).content[0].text;
  assert.doesNotMatch(body, /reply was lost|Find them/);
});

let bad = 0;
for (const [n, f] of tests) {
  try { await f(); console.log("ok  ", n); } catch (e) { bad++; console.log("FAIL", n, "\n   ", e.message.split("\n").slice(0, 6).join("\n    ")); }
}
process.exit(bad ? 1 : 0);
