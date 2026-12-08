import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveE2eTests } from "../src/e2e-save-tests.js";
import { caseHash } from "../src/e2e-verify.js";
import { readE2e } from "../src/e2e-model.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qa-save-"));
let n = 0;
function suite(cases, raw) {
  const dir = path.join(tmp, `s${n++}`);
  fs.mkdirSync(dir);
  const md = cases.map((c) => [
    `### ${c.id} · P1 · ${c.title}`, `Feature: F1 · Type: happy`, "Covers: R1", "Tier: core · Depth: screen", "Run mode: phone", c.body, "",
  ].join("\n")).join("\n");
  fs.writeFileSync(path.join(dir, "TESTCASES.md"), raw ?? `# Cases\n\n${md}\n`);
  fs.writeFileSync(path.join(dir, "INVENTORY.md"), "# Inventory\n");
  const m = readE2e(dir);
  const rows = [...new Set(m.cases.map((c) => c.id))].map((id) => `| ${id} | 1 | approved | independent | ${caseHash(m, id)} | 2026-11-14 | R1: ok. |`);
  fs.writeFileSync(path.join(dir, "VERIFY.md"), `# Verifier verdicts\n\n| Item | Attempt | Verdict | By | Text | Date | Reason |\n| --- | --- | --- | --- | --- | --- | --- |\n${rows.join("\n")}\n`);
  return dir;
}
function phone(listApps = "") {
  const calls = [];
  return { calls, async request({ params }) {
    const { device, ...args } = params.arguments; calls.push({ name: params.name, args });
    if (params.name === "list_apps") return { content: [{ type: "text", text: listApps }] };
    return { content: [{ type: "text", text: JSON.stringify({ created: args.tests.map((t) => t.key), skipped_existing: [], failed: [] }) }] };
  } };
}
const cp = (s) => Array.from(s).length;
const BAD = /[\p{Cc}\p{Cf}]/u;
/** The phone's rules; returns violations. */
function violations(args) {
  const v = [];
  const chk = (label, s) => { if (/\{\{|\}\}/.test(s)) v.push(`${label}: brace pair`); if (/[\p{Cc}\p{Cf}]/u.test(s.replace(/[\n\t]/g, ""))) v.push(`${label}: control/Cf`); if (/[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))) v.push(`${label}: lone surrogate`); };
  const a = args.app;
  if (!(cp(a.name) >= 1 && cp(a.name) <= 40)) v.push(`app.name length ${cp(a.name)}`);
  chk("app.name", a.name);
  if (a.name !== a.name.trim()) v.push("app.name untrimmed");
  const keys = new Set();
  for (const t of args.tests) {
    if (!/^TC-[A-Za-z0-9]+$/.test(t.key)) v.push(`key ${t.key}`);
    if (keys.has(t.key)) v.push(`duplicate key ${t.key}`); keys.add(t.key);
    if (!t.name.startsWith(`${t.key} · `)) v.push(`name prefix ${JSON.stringify(t.name)}`);
    if (cp(t.name) > 100) v.push("name>100");
    if (cp(t.description) > 500) v.push("desc>500");
    if (cp(t.prompt) > 10000) v.push("prompt>10000");
    if (cp(t.expected) > 2000) v.push("expected>2000");
    if (t.expected.split("\n").filter((l) => l.trim()).length > 20) v.push("expected lines>20");
    for (const f of ["name", "description", "prompt", "expected"]) chk(`${t.key}.${f}`, t[f]);
  }
  return v;
}
async function sent(cases, { listApps = "", app_name, raw } = {}) {
  const p = phone(listApps);
  const dir = suite(cases, raw);
  const r = await saveE2eTests({ dir, package: "com.example.app", app_name, device: "S23" }, { phones: p, cwd: null });
  return { r, calls: p.calls.filter((c) => c.name === "save_tests"), all: p.calls };
}
const ok = (title, body = "Steps:\n1. a\nExpected: b.", id = "TC-1") => ({ id, title, body });
const allViolations = (calls) => calls.flatMap((c) => violations(c.args));

test("name cut at 100 mid-escape keeps phone-valid name", async () => {
  const titles = [];
  for (let i = 90; i < 105; i++) titles.push("x".repeat(i - 7) + "{{{{{{{{{{{{");
  const cases = titles.map((t, i) => ok(t, undefined, `TC-${i}`));
  const { calls } = await sent(cases);
  assert.deepEqual(allViolations(calls), []);
});
test("title with trailing/ leading whitespace around cut 100 (name ends with space ok) and braces after cut", async () => {
  const cases = [];
  for (let i = 85; i < 105; i++) cases.push(ok("}".repeat(i) , undefined, `TC-${i}`));
  const { calls } = await sent(cases);
  assert.deepEqual(allViolations(calls), []);
});
test("control chars in title/steps/expected/start/cleanup/app_name", async () => {
  const junk = "a\u0000b\u001bc\u000bd\u000ce\u0085f g​h‮i﻿j­k⁦l";
  const body = `Start: ${junk}\nSteps:\n1. ${junk}\nExpected: ${junk}\nCleanup: ${junk}`;
  const { calls } = await sent([ok(junk, body)], { app_name: `{{${junk}}}` });
  assert.deepEqual(allViolations(calls), []);
});
test("app name from list_apps with control chars and >40 and braces", async () => {
  const label = "{{" + "N\u0000".repeat(30) + "\u001b" + "{{{{";
  const { calls } = await sent([ok("t")], { listApps: `${label}  com.example.app` });
  assert.deepEqual(allViolations(calls), []);
});
test("app name > 40 cut mid-escape", async () => {
  const { calls } = await sent([ok("t")], { app_name: "x".repeat(39) + "{{{{{{" });
  assert.deepEqual(allViolations(calls), []);
});
test("app name whitespace-only after clean falls back to package", async () => {
  const { calls } = await sent([ok("t")], { app_name: "​\u0000" });
  assert.deepEqual(allViolations(calls), []);
});
test("CRLF file", async () => {
  const raw = "# Cases\r\n\r\n### TC-1 · P1 · crlf\r\nFeature: F1 · Type: happy\r\nCovers: R1\r\nTier: core · Depth: screen\r\nRun mode: phone\r\nSteps:\r\n1. a\r\nExpected: b {{x}}\r\n";
  const { calls, r } = await sent([], { raw });
  assert.equal(calls.length, 1, r.content[0].text);
  assert.deepEqual(allViolations(calls), []);
});
test("lone CR line ends", async () => {
  const raw = "# Cases\n\n### TC-1 · P1 · cr\nFeature: F1 · Type: happy\nCovers: R1\nTier: core · Depth: screen\nRun mode: phone\nSteps:\r1. a\rExpected:\r- one\r- two {{\n";
  const { calls, r } = await sent([], { raw });
  assert.deepEqual(allViolations(calls), [], r.content[0].text);
});
test("more than 20 expected lines is skipped, not sent", async () => {
  const exp = Array.from({ length: 21 }, (_, i) => `- line ${i}`).join("\n");
  const { calls, r } = await sent([ok("many", `Steps:\n1. a\nExpected:\n${exp}`)]);
  assert.deepEqual(allViolations(calls), []);
  assert.match(r.content[0].text, /over_limit/);
});
test("expected over 2000 code points with astral chars", async () => {
  const { calls } = await sent([ok("astral", `Steps:\n1. a\nExpected: ${"😀".repeat(1500)}`)]);
  // 1500 code points fits the phone: must be sent
  assert.equal(calls.length, 1);
});
test("expected exactly 2000 code points is sent", async () => {
  const { calls } = await sent([ok("edge", `Steps:\n1. a\nExpected: ${"y".repeat(2000)}`)]);
  assert.equal(calls.length, 1);
});
test("braces in expected after escape stay within limits (escape grows text)", async () => {
  // 1000 "{{" -> 1000 "{ {" ... escape makes text longer than raw but limit checked after
  const { calls } = await sent([ok("grow", `Steps:\n1. a\nExpected: ${"{{".repeat(900)}`)]);
  assert.deepEqual(allViolations(calls), []);
});
test("keys like TC-12a and TC-B1 pass", async () => {
  const { calls } = await sent([ok("a", undefined, "TC-12a"), ok("b", undefined, "TC-B1")]);
  assert.deepEqual(allViolations(calls), []);
  assert.equal(calls[0].args.tests.length, 2);
});
test("duplicate ids are not both sent in one call", async () => {
  const { calls, r } = await sent([ok("one"), ok("two")]);
  assert.deepEqual(allViolations(calls), [], r.content[0].text);
});
test("empty-ish title: name keeps '<key> · ' prefix", async () => {
  const { calls } = await sent([ok("​​")]);
  assert.deepEqual(allViolations(calls), []);
});
test("title that is only braces/space then trim", async () => {
  const { calls } = await sent([ok("\u0000")]);
  assert.deepEqual(allViolations(calls), []);
});
test("feature name with braces/control in description", async () => {
  const raw = "# Cases\n\n### TC-1 · P1 · t\nFeature: F1 · Type: happy\nCovers: R1\nTier: core · Depth: screen\nRun mode: phone\nSteps:\n1. a\nExpected: b\n";
  const { calls } = await sent([], { raw });
  assert.deepEqual(allViolations(calls), []);
});
test("code fence in steps containing field-like lines", async () => {
  const body = "Steps:\n1. run\n```\nExpected: fake\nCleanup: fake {{\n```\nExpected: real";
  const { calls } = await sent([ok("fence", body)]);
  assert.deepEqual(allViolations(calls), []);
  assert.match(calls[0].args.tests[0].expected, /^real$/);
});
test("45 cases: batches 20,20,5", async () => {
  const cases = Array.from({ length: 45 }, (_, i) => ok(`t${i}`, undefined, `TC-${i + 1}`));
  const { calls } = await sent(cases);
  assert.deepEqual(calls.map((c) => c.args.tests.length), [20, 20, 5]);
});
test("device any refused with no phone call", async () => {
  const p = phone(); const dir = suite([ok("t")]);
  const r = await saveE2eTests({ dir, package: "com.example.app", device: "any" }, { phones: p, cwd: null });
  assert.equal(r.isError, true); assert.equal(p.calls.length, 0);
});
test("device omitted: no refusal path issue (sent with device undefined)", async () => {
  const p = phone(); const dir = suite([ok("t")]);
  const r = await saveE2eTests({ dir, package: "com.example.app" }, { phones: p, cwd: null });
  assert.equal(r.isError, undefined);
});
test("dir escape: ../ outside project is refused", async () => {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "qa-proj-")); 
  const outside = path.join(os.homedir(), "qa-outside-" + process.pid); fs.mkdirSync(outside, { recursive: true });
  try {
    fs.writeFileSync(path.join(outside, "TESTCASES.md"), "# x\n");
    const p = phone();
    const r = await saveE2eTests({ dir: outside, package: "com.example.app", device: "S" }, { phones: p, cwd: `file://${proj}` });
    assert.equal(r.isError, true, r.content[0].text);
    assert.match(r.content[0].text, /can only use local files/);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});
test("dir symlink out of root refused", async () => {
  const proj = fs.mkdtempSync(path.join(os.homedir(), "qa-proj2-"));
  const outside = path.join(os.homedir(), "qa-outside2-" + process.pid); fs.mkdirSync(outside, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(proj, "link"));
    fs.writeFileSync(path.join(outside, "TESTCASES.md"), "# x\n");
    const r = await saveE2eTests({ dir: "link", package: "com.example.app", device: "S" }, { phones: phone(), cwd: proj });
    assert.equal(r.isError, true, r.content[0].text);
    assert.match(r.content[0].text, /can only use local files/);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); }
});
test("retry once on transport failure, not twice", async () => {
  let n = 0; const dir = suite([ok("t")]);
  const phones = { async request({ params }) { if (params.name === "list_apps") return { content: [{ type: "text", text: "" }] }; n++; throw new Error("boom"); } };
  const r = await saveE2eTests({ dir, package: "com.example.app", device: "S" }, { phones, cwd: null });
  assert.equal(n, 2); assert.equal(r.isError, true);
});
test("phone isError (not transport) is not retried", async () => {
  let n = 0; const dir = suite([ok("t")]);
  const phones = { async request({ params }) { if (params.name === "list_apps") return { content: [{ type: "text", text: "" }] }; n++; return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "busy", message: "busy" }) }] }; } };
  await saveE2eTests({ dir, package: "com.example.app", device: "S" }, { phones, cwd: null });
  assert.equal(n, 1);
});
test("an earlier-batch result: partial created counted when later batch fails", async () => {
  const cases = Array.from({ length: 25 }, (_, i) => ok(`t${i}`, undefined, `TC-${i + 1}`));
  const dir = suite(cases); let k = 0;
  const phones = { async request({ params }) { if (params.name === "list_apps") return { content: [{ type: "text", text: "" }] }; k++; if (k === 2) return { isError: true, content: [{ type: "text", text: "No tool named save_tests" }] }; return { content: [{ type: "text", text: JSON.stringify({ created: params.arguments.tests.map((t) => t.key), skipped_existing: [], failed: [] }) }] }; } };
  const r = await saveE2eTests({ dir, package: "com.example.app", device: "S" }, { phones, cwd: null });
  assert.match(r.content[0].text, /"created": 20/); assert.match(r.content[0].text, /too old/);
});
test("long key (96 chars) keeps the name prefix after the 100 cut", async () => {
  const { calls } = await sent([ok("title", undefined, "TC-" + "a".repeat(94))]);
  assert.deepEqual(allViolations(calls), []);
});
