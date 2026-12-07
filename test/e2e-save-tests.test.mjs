/**
 * save_e2e_tests: an e2e suite's phone cases become `save_tests` calls on the phone, 20 at a time.
 *
 * Run: node test/e2e-save-tests.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { saveE2eTests } from "../src/e2e-save-tests.js";
import { caseHash } from "../src/e2e-verify.js";
import { readE2e } from "../src/e2e-model.js";
import { createSessionTools } from "../src/session-tools.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "save-e2e-"));
const j = (r) => JSON.parse(r.content[0].text.split("\n\n")[0]);
const msg = (r) => r.content[0].text;

/** A suite folder whose cases are all approved, from [cases]: {id, title, body, mode?, type?, needs?, retired?, approved?}. */
function suite(name, cases) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const md = cases.map((c) => [
    `### ${c.id} · P1 · ${c.title}`,
    `Feature: F1 · Type: ${c.type ?? "happy"}`,
    ...(c.retired ? [`Retired: ${c.retired}`] : []),
    "Covers: R1",
    "Tier: core · Depth: screen",
    ...(c.needs ? [`Needs: ${c.needs}`] : []),
    `Run mode: ${c.mode ?? "phone"}`,
    ...(c.mode === "manual" ? ["Why manual: a second phone."] : []),
    c.body,
    "",
  ].join("\n")).join("\n");
  fs.writeFileSync(path.join(dir, "TESTCASES.md"), `# Cases\n\n${md}\n`);
  fs.writeFileSync(path.join(dir, "INVENTORY.md"), "# Inventory\n");
  const m = readE2e(dir);
  const rows = cases.filter((c) => c.approved !== false && !c.retired && c.type !== "setup").map((c) => `| ${c.id} | 1 | approved | independent | ${caseHash(m, c.id)} | 2026-11-14 | R1: ok. |`);
  fs.writeFileSync(path.join(dir, "VERIFY.md"), `# Verifier verdicts\n\n| Item | Attempt | Verdict | By | Text | Date | Reason |\n| --- | --- | --- | --- | --- | --- | --- |\n${rows.join("\n")}\n`);
  return dir;
}

/** A phones whose request is the fake phone's: [reply](name, args, n) answers each call. */
function fakePhones(reply) {
  const calls = [];
  return {
    calls,
    async request({ method, params }) {
      assert.equal(method, "tools/call");
      const { device, ...args } = params.arguments;
      calls.push({ name: params.name, args, device });
      return reply(params.name, args, calls.length);
    },
  };
}
const saved = (args) => ({ content: [{ type: "text", text: JSON.stringify({ created: args.tests.map((t) => t.key), skipped_existing: [], failed: [] }) }] });
const phoneOk = (name, args) => (name === "list_apps" ? { content: [{ type: "text", text: "Calendar Notes  com.example.notes.pro\nMy Notes  com.example.notes\nOther  com.other" }] } : saved(args));
const save = (dir, phones, extra = {}) => saveE2eTests({ dir, package: "com.example.notes", device: "S23", ...extra }, { phones, cwd: null });

// One case of each kind: eligible, and one per skip reason.
const kinds = suite("kinds", [
  { id: "TC-1", title: "Eligible with start", body: "Start: a fresh install.\nSteps:\n1. Tap \"New\".\nExpected: the title is in the list.\nCleanup: delete the note." },
  { id: "TC-2", title: "No start, list expected", body: "Steps:\n1. Tap \"Search\".\nExpected:\n- Step 1: \"A\" shows.\n- \"B\" is gone." },
  { id: "TC-3", title: "Braces", body: "Steps:\n1. Type {{{x}}}.\nExpected: {{y}} stays." },
  { id: "TC-4", title: "Manual", mode: "manual", body: "Expected: x." },
  { id: "TC-5", title: "Task", mode: "task", body: "Expected: x." },
  { id: "TC-6", title: "Setup", type: "setup", body: "Steps:\n1. Sign in." },
  { id: "TC-7", title: "Retired", retired: "gone", body: "Expected: x." },
  { id: "TC-8", title: "Needs", needs: "TC-1", body: "Expected: x." },
  { id: "TC-9", title: "Not approved", approved: false, body: "Expected: x." },
  { id: "TC-10", title: "Uses adb", body: "Steps:\n1. Run adb shell am start.\nExpected: x." },
  { id: "TC-11", title: "Too long", body: `Steps:\n1. ${"x".repeat(10001)}\nExpected: x.` },
]);
{
  const phones = fakePhones(phoneOk);
  const r = j(await save(kinds, phones));
  assert.equal(r.created, 3);
  assert.deepEqual(r.skipped.map((s) => `${s.key}:${s.reason}`).sort(), ["TC-10:adb", "TC-11:over_limit", "TC-4:manual", "TC-5:task", "TC-6:setup", "TC-7:retired", "TC-8:needs", "TC-9:not_approved"]);
  const send = phones.calls.filter((c) => c.name === "save_tests");
  assert.equal(send.length, 1);
  assert.equal(send[0].device, "S23");
  const { app, source, tests } = send[0].args;
  assert.deepEqual(app, { package: "com.example.notes", name: "My Notes" }, "name from list_apps");
  assert.match(source, /^e2e suite from .+ on \d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(tests.map((t) => t.key), ["TC-1", "TC-2", "TC-3"]);
  assert.equal(tests[0].name, "TC-1 · Eligible with start");
  assert.match(tests[0].prompt, /on My Notes \(package com\.example\.notes\)/);
  assert.match(tests[0].prompt, /Start: a fresh install\.\nSteps:\n1\. Tap "New"\.\nExpected:\nthe title is in the list\.\nThen clean up: delete the note\./);
  assert.equal(tests[0].expected, "the title is in the list.");
  assert.match(tests[0].description, /^F1 · P1 · Self-judged/);
  assert.match(tests[0].description, /Saved by .+ from an e2e suite on \d{4}-\d{2}-\d{2}\.$/);
  assert.match(tests[1].prompt, /Start: Open My Notes from the launcher\./);
  assert.match(tests[1].prompt, /Then clean up: nothing/);
  assert.equal(tests[1].expected, "- Step 1: \"A\" shows.\n- \"B\" is gone.");
  for (const t of tests) for (const f of ["name", "description", "prompt", "expected"]) assert.ok(!/\{\{|\}\}/.test(t[f]), `${t.key} ${f} has a brace pair`);
  assert.ok(tests[2].prompt.includes("{x}"), "the field's text is kept");
}

// App name: the argument wins and the phone is not asked; no label falls back to the package; cut at 40.
{
  const phones = fakePhones(phoneOk);
  await save(kinds, phones, { app_name: "Mine" });
  assert.deepEqual(phones.calls.map((c) => c.name), ["save_tests"]);
  assert.equal(phones.calls[0].args.app.name, "Mine");
  const none = fakePhones((n, a) => (n === "list_apps" ? { content: [{ type: "text", text: "No launchable app matches \"com.example.notes\"." }] } : saved(a)));
  await save(kinds, none);
  assert.equal(none.calls.at(-1).args.app.name, "com.example.notes");
  const long = fakePhones(phoneOk);
  await save(kinds, long, { app_name: "😀".repeat(45) });
  assert.equal(Array.from(long.calls[0].args.app.name).length, 40);
}

// A name is cut at 100 by code point; a description at 500.
{
  const dir = suite("long", [{ id: "TC-1", title: "😀".repeat(150), body: "Expected: x." }]);
  const phones = fakePhones(phoneOk);
  await save(dir, phones, { app_name: "N" });
  const t = phones.calls[0].args.tests[0];
  assert.equal(Array.from(t.name).length, 100);
  assert.ok(t.name.startsWith("TC-1 · "));
  assert.ok(Array.from(t.description).length <= 500);
}

// 45 eligible cases go in calls of 20, 20, 5; replies add up.
{
  const dir = suite("many", Array.from({ length: 45 }, (_, i) => ({ id: `TC-${i + 1}`, title: `Case ${i + 1}`, body: "Expected: x." })));
  const phones = fakePhones((n, a) => (a.tests.length === 20 && a.tests[0].key === "TC-21" ? { content: [{ type: "text", text: JSON.stringify({ created: a.tests.slice(1).map((t) => t.key), skipped_existing: ["TC-21"], failed: [] }) }] } : n === "save_tests" && a.tests[0].key === "TC-41" ? { content: [{ type: "text", text: JSON.stringify({ created: [], skipped_existing: [], failed: [{ key: "TC-41", error: "500: boom" }] }) }] } : saved(a)));
  const r = j(await save(dir, phones, { app_name: "N" }));
  assert.deepEqual(phones.calls.map((c) => c.args.tests.length), [20, 20, 5]);
  assert.equal(r.created, 39);
  assert.deepEqual(r.skipped_existing, ["TC-21"]);
  assert.deepEqual(r.failed, [{ key: "TC-41", error: "500: boom" }]);
  assert.match(msg(await save(dir, fakePhones((n, a) => saved(a)), { app_name: "N" })), /My skills.*N testing/s);
}

// An old phone, needs_setup, busy: stop with the reason.
{
  const refuse = (text) => fakePhones(() => ({ isError: true, content: [{ type: "text", text }] }));
  const old = await save(kinds, refuse("No tool named save_tests"), { app_name: "N" });
  assert.equal(old.isError, true);
  assert.match(msg(old), /too old to save tests\. Update CodeDroid on the phone, then call save_e2e_tests again/);
  for (const e of ["needs_setup", "busy"]) {
    const r = await save(kinds, refuse(JSON.stringify({ error: e, message: `phone says ${e}` })), { app_name: "N" });
    assert.equal(r.isError, true);
    assert.match(msg(r), new RegExp(`phone says ${e}`));
  }
}

// A transport failure is retried once; a second one is reported, not thrown.
{
  let n = 0;
  const flaky = fakePhones((name, a) => { if (n++ === 0) throw new Error("request timed out"); return saved(a); });
  const r = await save(kinds, flaky, { app_name: "N" });
  assert.equal(j(r).created, 3);
  assert.equal(flaky.calls.length, 2);
  const dead = fakePhones(() => { throw new Error("connection closed"); });
  const r2 = await save(kinds, dead, { app_name: "N" });
  assert.equal(r2.isError, true);
  assert.equal(dead.calls.length, 2);
  assert.match(msg(r2), /connection closed/);
}

// Nothing eligible: the phone is not touched.
{
  const dir = suite("none", [{ id: "TC-1", title: "m", mode: "manual", body: "Expected: x." }]);
  const phones = fakePhones(phoneOk);
  const r = j(await save(dir, phones));
  assert.equal(phones.calls.length, 0);
  assert.equal(r.created, 0);
  assert.deepEqual(r.skipped, [{ key: "TC-1", reason: "manual" }]);
}

// Refusals: "any" device, a missing folder, a folder outside the project and temp, no package.
{
  const phones = fakePhones(phoneOk);
  assert.match(msg(await save(kinds, phones, { device: "any" })), /device/);
  assert.match(msg(await save(path.join(tmp, "nope"), phones)), /not found/);
  assert.equal((await saveE2eTests({ dir: "/etc", package: "x.y" }, { phones, cwd: null })).isError, true);
  assert.equal((await saveE2eTests({ dir: kinds }, { phones, cwd: null })).isError, true);
  assert.equal(phones.calls.length, 0);
}

// Wired as a local tool, by name and schema.
{
  const tool = createSessionTools({ phones: fakePhones(phoneOk) }).localTools.find((t) => t.definition.name === "save_e2e_tests");
  assert.ok(tool);
  assert.deepEqual(tool.definition.inputSchema.required, ["dir", "package"]);
  assert.equal(tool.definition.annotations.destructiveHint, false);
  assert.equal((await tool.handler({ dir: kinds, package: "com.example.notes", app_name: "N" }, { meta: {} })).isError, undefined);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("e2e-save-tests: ok");
