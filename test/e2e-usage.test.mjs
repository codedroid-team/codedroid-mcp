/**
 * `codedroid-mcp e2e usage start|stop`: what a run of an app-e2e step cost, read from the Claude Code
 * transcript of the session that ran it, saved to e2e/usage.jsonl and beside the day's report.
 *
 * Run: node test/e2e-usage.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { summarize, usageStart, usageStop, localDay } from "../src/e2e-usage.js";
import { readE2e } from "../src/e2e-model.js";
import { quality } from "../src/e2e-quality.js";
import { renderPages, stalePages } from "../src/e2e-html.js";
import { runE2eReport } from "../src/e2e-report.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-usage-"));
const fixture = new URL("./fixtures/e2e-sample", import.meta.url).pathname;
const bin = new URL("../src/index.js", import.meta.url).pathname;
let n = 0;
const fresh = () => {
  const dir = path.join(tmp, `case${n++}`, "e2e");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const T0 = Date.parse("2026-11-24T10:00:00Z");
const at = (s) => new Date(T0 + s * 1000).toISOString();
const asst = (s, req, model, usage, tools = []) => ({
  type: "assistant", timestamp: at(s), requestId: req,
  message: { model, usage, content: tools.map(([id, name]) => ({ type: "tool_use", id, name, input: {} })) },
});
const U = (input, output, read = 0, w5 = 0, w1 = 0) => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: read,
  cache_creation_input_tokens: w5 + w1, cache_creation: { ephemeral_5m_input_tokens: w5, ephemeral_1h_input_tokens: w1 },
});

// --- summarize: dedupe, window, per-model sums, prices, tool calls
{
  const entries = [
    asst(-5, "r0", "claude-opus-5-5", U(9999, 9999)), // before the run
    asst(1, "r1", "claude-opus-5-5", U(1000, 1000, 1000, 1000, 1000), [["t1", "mcp__codedroid__tap"]]),
    asst(1, "r1", "claude-opus-5-5", U(1000, 1000, 1000, 1000, 1000), [["t1", "mcp__codedroid__tap"]]), // same response, logged twice
    asst(2, "r2", "claude-opus-5-5", U(0, 0), [["t2", "mcp__plugin_codedroid_codedroid__get_screen"], ["t3", "Bash"]]),
    asst(3, "r3", "claude-sonnet-5-5", U(2000, 500), [["t4", "mcp__codedroid__tap"]]),
    asst(4, "r4", "<synthetic>", U(0, 0)),
    { type: "user", timestamp: at(4), message: { content: "hi" } },
    asst(99, "r9", "claude-opus-5-5", U(9999, 9999)), // after the run
  ];
  const s = summarize(entries, { from: T0, to: T0 + 60_000 });
  assert.equal(s.requests, 3);
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);
  const { usd: opusUsd, ...opus } = s.models["claude-opus-5-5"];
  assert.deepEqual(opus, { requests: 2, input: 1000, output: 1000, cache_read: 1000, cache_write_5m: 1000, cache_write_1h: 1000 });
  close(opusUsd, 0.004 + 0.02 + 0.0002 + 0.005 + 0.008);
  const { usd: sonUsd, ...son } = s.models["claude-sonnet-5-5"];
  assert.deepEqual(son, { requests: 1, input: 2000, output: 500, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
  close(sonUsd, 0.004 + 0.005);
  assert.equal(s.models["<synthetic>"], undefined);
  assert.deepEqual(s.tokens, { input: 3000, output: 1500, cache_read: 1000, cache_write: 2000 });
  close(s.usd_estimate, 0.0372 + 0.009);
  assert.deepEqual(s.unpriced, []);
  assert.deepEqual(s.tool_calls, { total: 4, codedroid: 3, by_tool: { tap: 2, get_screen: 1 } });
}
// Property: duplicating and shuffling entries (a transcript logs one response 1-3 times, files are read in any
// order) never changes the totals. Seeded, so a failure repeats.
{
  let seed = 42;
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % k; };
  const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];
  for (let trial = 0; trial < 200; trial++) {
    const base = Array.from({ length: 1 + rnd(12) }, (_, i) => asst(rnd(20), `r${i}`, MODELS[rnd(4)], U(rnd(5000), rnd(900), rnd(9000), rnd(3000), rnd(3000)), rnd(2) ? [[`t${i}`, `mcp__codedroid__${["tap", "swipe", "get_screen"][rnd(3)]}`]] : []));
    const noisy = base.flatMap((e) => Array.from({ length: 1 + rnd(3) }, () => structuredClone(e)));
    for (let i = noisy.length - 1; i > 0; i--) { const j = rnd(i + 1); [noisy[i], noisy[j]] = [noisy[j], noisy[i]]; }
    const w = { from: T0 + rnd(5) * 1000, to: T0 + (10 + rnd(10)) * 1000 };
    const a = summarize(base, w), b = summarize(noisy, w);
    assert.deepEqual(b.tokens, a.tokens, `trial ${trial}`);
    assert.deepEqual(b.tool_calls, a.tool_calls, `trial ${trial}`);
    assert.equal(b.requests, a.requests);
    assert.ok(Math.abs(b.usd_estimate - a.usd_estimate) < 1e-9, `trial ${trial}`);
  }
}
// The window includes both ends.
{
  const s = summarize([asst(0, "a", "claude-opus-5-5", U(1, 0)), asst(10, "b", "claude-opus-5-5", U(1, 0)), asst(10.001, "c", "claude-opus-5-5", U(1, 0))], { from: T0, to: T0 + 10_000 });
  assert.equal(s.tokens.input, 2);
}
// A model without a price: its tokens count, the $ estimate is null rather than too low.
{
  const s = summarize([asst(1, "a", "claude-opus-4-1", U(10, 10)), asst(2, "b", "claude-opus-5-5", U(10, 10))], { from: T0, to: T0 + 10_000 });
  assert.equal(s.models["claude-opus-4-1"].usd, null);
  assert.equal(s.usd_estimate, null);
  assert.deepEqual(s.unpriced, ["claude-opus-4-1"]);
  assert.equal(s.tokens.input, 20);
}
// Without the cache_creation split, every cache write counts as a 5-minute write; an entry without requestId still counts once.
{
  const e = asst(1, undefined, "claude-haiku-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 });
  const s = summarize([e], { from: T0, to: T0 + 10_000 });
  assert.equal(s.models["claude-haiku-5-5"].cache_write_5m, 1_000_000);
  assert.equal(s.models["claude-haiku-5-5"].usd, 0.125);
}

// --- start / stop on a fake Claude config dir
const claudeDir = path.join(tmp, "claude");
const SID = "11111111-2222-3333-4444-555555555555";
const proj = path.join(claudeDir, "projects", "-some-project");
fs.mkdirSync(path.join(proj, SID, "subagents"), { recursive: true });
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
fs.writeFileSync(path.join(proj, `${SID}.jsonl`), jsonl([asst(1, "m1", "claude-opus-5-5", U(100, 10), [["x1", "mcp__codedroid__tap"]])]) + "not json\n");
fs.writeFileSync(path.join(proj, SID, "subagents", "agent-a.jsonl"), jsonl([asst(2, "s1", "claude-sonnet-5-5", U(50, 5), [["x2", "mcp__codedroid__get_screen"]])]));
fs.writeFileSync(path.join(proj, "other-session.jsonl"), jsonl([asst(2, "o1", "claude-opus-5-5", U(7777, 7777))]));

{
  const dir = fresh();
  const day = localDay(T0 + 30_000);
  fs.mkdirSync(path.join(dir, "reports", day), { recursive: true });
  let r = usageStart({ dir, step: "run", now: T0, session: SID });
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.ok(fs.existsSync(path.join(dir, ".usage-run.json")));
  r = usageStop({ dir, now: T0 + 30_000, claudeDir });
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.ok(!fs.existsSync(path.join(dir, ".usage-run.json")), "the open run is closed");
  const log = fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log.length, 1);
  const rec = log[0];
  assert.equal(rec.step, "run");
  assert.equal(rec.session, SID);
  assert.equal(rec.started, new Date(T0).toISOString());
  assert.equal(rec.wall_s, 30);
  assert.equal(rec.client, "claude-code");
  assert.deepEqual(rec.tokens, { input: 150, output: 15, cache_read: 0, cache_write: 0 }, "main and subagent transcripts, not another session's");
  assert.deepEqual(rec.tool_calls, { total: 2, codedroid: 2, by_tool: { tap: 1, get_screen: 1 } });
  assert.equal(typeof rec.usd_estimate, "number");
  assert.ok(rec.prices_as_of);
  const day1 = JSON.parse(fs.readFileSync(path.join(dir, "reports", day, "usage.json"), "utf8"));
  assert.deepEqual(day1.runs, [rec]);
  assert.ok(r.lines.some((l) => /run: 30 s, 2 CodeDroid tool calls, 165 tokens, \$0\.\d+ estimated/.test(l)), r.lines.join("\n"));

  // A second run the same day is added to the same usage.json and log.
  usageStart({ dir, step: "rerun", now: T0, session: SID });
  usageStop({ dir, now: T0 + 30_000, claudeDir });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "reports", day, "usage.json"), "utf8")).runs.length, 2);
  assert.equal(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim().split("\n").length, 2);
}
// No report folder for the day: only the log is written.
{
  const dir = fresh();
  usageStart({ dir, step: "explore", now: T0, session: SID });
  assert.equal(usageStop({ dir, now: T0 + 5_000, claudeDir }).code, 0);
  assert.ok(fs.existsSync(path.join(dir, "usage.jsonl")));
  assert.ok(!fs.existsSync(path.join(dir, "reports")));
}
// Stop with no open run: exit 2, nothing written.
{
  const dir = fresh();
  const r = usageStop({ dir, now: T0, claudeDir });
  assert.equal(r.code, 2);
  assert.match(r.lines[0], /No run is being recorded/);
  assert.ok(!fs.existsSync(path.join(dir, "usage.jsonl")));
}
// No Claude Code session (another client): time is kept, tokens are null and the record says why.
{
  const dir = fresh();
  usageStart({ dir, step: "prd", now: T0, session: null });
  const r = usageStop({ dir, now: T0 + 2_000, claudeDir });
  assert.equal(r.code, 0);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8"));
  assert.equal(rec.wall_s, 2);
  assert.equal(rec.tokens, null);
  assert.equal(rec.usd_estimate, null);
  assert.equal(rec.tool_calls, null);
  assert.match(rec.note, /no Claude Code session/);
}
// A session whose transcript is not found: same, with its own note.
{
  const dir = fresh();
  usageStart({ dir, step: "prd", now: T0, session: "99999999-0000-0000-0000-000000000000" });
  usageStop({ dir, now: T0 + 2_000, claudeDir });
  const rec = JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8"));
  assert.equal(rec.tokens, null);
  assert.match(rec.note, /transcript not found/);
}
// A session id that is not a plain id is never used as a path.
{
  const dir = fresh();
  assert.match(usageStart({ dir, step: "prd", now: T0, session: "../../etc/passwd" }).lines.at(-1), /no Claude Code session: time only/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".usage-run.json"), "utf8")).session, null);
  usageStop({ dir, now: T0 + 2_000, claudeDir });
  const rec = JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8"));
  assert.equal(rec.session, null);
  assert.equal(rec.tokens, null);
}
// A hand-edited open run with an unsafe session is not used as a path either.
{
  const dir = fresh();
  fs.writeFileSync(path.join(dir, ".usage-run.json"), JSON.stringify({ step: "run", started: new Date(T0).toISOString(), session: `../projects/-some-project/${SID}` }));
  usageStop({ dir, now: T0 + 1_000, claudeDir });
  const rec = JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8"));
  assert.equal(rec.session, null);
  assert.equal(rec.tokens, null);
}
// Starting while a run is open replaces it and says so.
{
  const dir = fresh();
  usageStart({ dir, step: "cujs", now: T0, session: SID });
  const r = usageStart({ dir, step: "testcases", now: T0 + 1_000, session: SID });
  assert.equal(r.code, 0);
  assert.ok(r.lines.some((l) => /Dropped the unfinished cujs run/.test(l)), r.lines.join("\n"));
  usageStop({ dir, now: T0 + 3_000, claudeDir });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8")).step, "testcases");
}
// A step name that is not a plain word is refused; a missing folder is exit 2.
{
  const dir = fresh();
  assert.equal(usageStart({ dir, step: "a b", now: T0 }).code, 2);
  assert.equal(usageStart({ dir, step: undefined, now: T0 }).code, 2);
  assert.equal(usageStart({ dir: path.join(tmp, "nope"), step: "run", now: T0 }).code, 2);
  assert.equal(usageStop({ dir: path.join(tmp, "nope"), now: T0, claudeDir }).code, 2);
  assert.ok(!fs.existsSync(path.join(dir, ".usage-run.json")));
}
// A usage.json that is not ours (bad JSON) is not overwritten: exit 2, the log still has the run.
{
  const dir = fresh();
  const day = localDay(T0);
  fs.mkdirSync(path.join(dir, "reports", day), { recursive: true });
  fs.writeFileSync(path.join(dir, "reports", day, "usage.json"), "{broken");
  usageStart({ dir, step: "run", now: T0, session: SID });
  const r = usageStop({ dir, now: T0, claudeDir });
  assert.equal(r.code, 2);
  assert.equal(fs.readFileSync(path.join(dir, "reports", day, "usage.json"), "utf8"), "{broken");
  assert.ok(fs.existsSync(path.join(dir, "usage.jsonl")));
}

// Fast mode doubles the price; a "[1m]" suffix on the model name is the same model; a tool_use without id still counts.
{
  const fast = { ...U(1_000_000, 0), speed: "fast" };
  const e = asst(1, "f", "claude-opus-5-5[1m]", fast, [[undefined, "mcp__codedroid__swipe"]]);
  const s = summarize([e], { from: T0, to: T0 + 10_000 });
  assert.equal(s.models["claude-opus-5-5"].usd, 8);
  assert.deepEqual(s.tool_calls.by_tool, { swipe: 1 });
  // A tool name that is not an MCP CodeDroid tool is counted in total only.
  const t = summarize([asst(1, "g", "claude-opus-5-5", U(0, 0), [["a", "mcp__github__x"], ["b", "mcp__codedroid"]])], { from: T0, to: T0 + 10_000 });
  assert.deepEqual(t.tool_calls, { total: 2, codedroid: 0, by_tool: {} });
}
// Malformed entries (content not a list, no model, non-numeric counts) count as zeros, never throw.
{
  const odd = { type: "assistant", timestamp: at(1), requestId: "q", message: { content: "text", usage: { input_tokens: "x" } } };
  const s = summarize([odd, null, { type: "assistant", timestamp: "not a date", message: {} }], { from: T0, to: T0 + 10_000 });
  assert.deepEqual(s.models.unknown, { requests: 1, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, usd: null });
  assert.equal(s.tool_calls.total, 0);
}
// A transcript that cannot be read: exit 2, the open run stays for a retry.
if (process.getuid?.() !== 0) {
  const cfg = path.join(tmp, "claude3");
  const sid3 = "33333333-0000-0000-0000-000000000000";
  fs.mkdirSync(path.join(cfg, "projects", "p"), { recursive: true });
  const t = path.join(cfg, "projects", "p", `${sid3}.jsonl`);
  fs.writeFileSync(t, "");
  fs.chmodSync(t, 0);
  const dir = fresh();
  usageStart({ dir, step: "run", now: T0, session: sid3 });
  const r = usageStop({ dir, now: T0, claudeDir: cfg });
  assert.equal(r.code, 2);
  assert.match(r.lines[0], /Cannot read the transcript: EACCES/);
  assert.ok(fs.existsSync(path.join(dir, ".usage-run.json")));
  fs.chmodSync(t, 0o600);
}
// A Claude config dir with no projects folder, and a session with no subagents folder.
{
  const dir = fresh();
  usageStart({ dir, step: "prd", now: T0, session: SID });
  usageStop({ dir, now: T0 + 1_000, claudeDir: path.join(tmp, "no-such-config") });
  assert.match(JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8")).note, /transcript not found/);
  const cfg = path.join(tmp, "claude2");
  const sid2 = "22222222-0000-0000-0000-000000000000";
  fs.mkdirSync(path.join(cfg, "projects", "p"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "projects", "p", `${sid2}.jsonl`), jsonl([asst(1, "z", "claude-opus-4-1", U(5, 5))]));
  const dir2 = fresh();
  usageStart({ dir: dir2, step: "prd", now: T0, session: sid2 });
  const r = usageStop({ dir: dir2, now: T0 + 1_000, claudeDir: cfg });
  const rec = JSON.parse(fs.readFileSync(path.join(dir2, "usage.jsonl"), "utf8"));
  assert.deepEqual(rec.tokens, { input: 5, output: 5, cache_read: 0, cache_write: 0 });
  assert.match(rec.note, /no price for claude-opus-4-1/);
  assert.match(r.lines[0], /10 tokens, no \$ estimate/);
}
// usage.jsonl that is a link is never written through: exit 2, the open run stays.
{
  const dir = fresh();
  const outside = path.join(tmp, "outside.jsonl");
  fs.writeFileSync(outside, "");
  fs.symlinkSync(outside, path.join(dir, "usage.jsonl"));
  usageStart({ dir, step: "run", now: T0, session: SID });
  const r = usageStop({ dir, now: T0, claudeDir });
  assert.equal(r.code, 2);
  assert.match(r.lines[0], /Cannot write usage\.jsonl/);
  assert.equal(fs.readFileSync(outside, "utf8"), "");
  assert.ok(fs.existsSync(path.join(dir, ".usage-run.json")));
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith(".usage-run.json.")), [], "no claimed copy left");
  // .usage-run.json as a link: start refuses too.
  const d2 = fresh();
  fs.symlinkSync(outside, path.join(d2, ".usage-run.json"));
  assert.equal(usageStart({ dir: d2, step: "run", now: T0, session: SID }).code, 2);
  assert.equal(fs.readFileSync(outside, "utf8"), "");
}
// usage.json that is JSON but has no runs list: not overwritten.
{
  const dir = fresh();
  const day = localDay(T0);
  fs.mkdirSync(path.join(dir, "reports", day), { recursive: true });
  fs.writeFileSync(path.join(dir, "reports", day, "usage.json"), '{"other":1}');
  usageStart({ dir, step: "run", now: T0, session: SID });
  const r = usageStop({ dir, now: T0, claudeDir });
  assert.equal(r.code, 2);
  assert.match(r.lines[0], /no runs list/);
  assert.equal(fs.readFileSync(path.join(dir, "reports", day, "usage.json"), "utf8"), '{"other":1}');
}
// usage.json in the report folder that is a link: not written through.
{
  const dir = fresh();
  const day = localDay(T0);
  fs.mkdirSync(path.join(dir, "reports", day), { recursive: true });
  const outside = path.join(tmp, "outside-usage.json");
  fs.writeFileSync(outside, '{"runs":[]}');
  fs.symlinkSync(outside, path.join(dir, "reports", day, "usage.json"));
  usageStart({ dir, step: "run", now: T0, session: SID });
  const r = usageStop({ dir, now: T0, claudeDir });
  assert.equal(r.code, 2);
  assert.match(r.lines[0], /cannot write reports\/.*usage\.json/);
  assert.equal(fs.readFileSync(outside, "utf8"), '{"runs":[]}');
}

// --- the report page shows the day's usage.json, and goes stale when it changes
{
  const dir = fresh();
  fs.cpSync(fixture, dir, { recursive: true });
  const model0 = readE2e(dir);
  const report = model0.results.report;
  assert.ok(report, "the fixture has a report");
  const rdir = path.join(dir, path.dirname(report));
  const page = () => { const m = readE2e(dir); return renderPages(m, quality(m))[report.replace(/\.md$/, ".html")]; };
  assert.ok(!page().includes("Cost of this run"), "no usage.json: no cost section");
  const rec = { step: "run", started: at(0), ended: at(90), wall_s: 90, tokens: { input: 1234, output: 56, cache_read: 7, cache_write: 8 }, usd_estimate: 0.0123, tool_calls: { total: 12, codedroid: 10, by_tool: { tap: 6 } }, models: {} };
  fs.writeFileSync(path.join(rdir, "usage.json"), JSON.stringify({ runs: [rec, { ...rec, step: "<b>x</b>", usd_estimate: null }, { step: "bare" }, null] }));
  const html = page();
  assert.ok(html.includes("Cost of this run"), "cost section");
  assert.ok(html.includes("1,305"), "tokens of a run (input+output+cache)");
  assert.ok(html.includes("$0.0123"), "$ of a run");
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"), "step names are escaped");
  assert.ok(/Total[\s\S]*3 min[\s\S]*20/.test(html), "a total row");
  assert.ok(html.includes("not priced"), "a run without $ says so");
  assert.ok(html.includes("$0.0123 <span class=\"muted\">(some runs not priced)</span>"), "the total says it is partial");
  // stale after usage.json changes
  const m1 = readE2e(dir);
  for (const [rel, h] of Object.entries(renderPages(m1, quality(m1)))) fs.writeFileSync(path.join(dir, rel), h);
  assert.deepEqual(stalePages(dir), []);
  fs.writeFileSync(path.join(rdir, "usage.json"), JSON.stringify({ runs: [rec] }));
  assert.deepEqual(stalePages(dir), [report.replace(/\.md$/, ".html")]);
  // unreadable usage.json, or one without a runs list: a problem, no crash, no cost section
  for (const [bad, why] of [["{nope", /is not readable: .*JSON/], ['{"other":1}', /is not readable: no runs list/]]) {
    fs.writeFileSync(path.join(rdir, "usage.json"), bad);
    const m = readE2e(dir);
    const html = renderPages(m, quality(m))[report.replace(/\.md$/, ".html")];
    assert.ok(m.problems.some((p) => /usage\.json/.test(p.file) && why.test(p.message)), JSON.stringify(m.problems));
    assert.ok(!html.includes("Cost of this run"));
  }
}

// --- e2e report finishes pending records: the response that ran stop reaches the transcript only after
// stop returns, so stop marks its record pending and the next e2e report counts it.
{
  const cfg = path.join(tmp, "claude-finish");
  const sid = "44444444-0000-0000-0000-000000000000";
  const pdir = path.join(cfg, "projects", "p");
  fs.mkdirSync(pdir, { recursive: true });
  const t = path.join(pdir, `${sid}.jsonl`);
  const dir = fresh();
  fs.cpSync(fixture, dir, { recursive: true });
  const T = new Date(2026, 0, 2, 12).getTime(); // local noon on the fixture's newest report day
  const rdir = path.join(dir, "reports", localDay(T));
  const atT = (s) => new Date(T + s * 1000).toISOString();
  const row = (s, req, usage, tools = []) => ({ type: "assistant", timestamp: atT(s), requestId: req, message: { model: "claude-opus-5-5", usage, content: tools.map(([id, name]) => ({ type: "tool_use", id, name })) } });
  fs.writeFileSync(t, jsonl([row(1, "a", U(100, 10), [["k1", "mcp__codedroid__tap"]])]));
  usageStart({ dir, step: "run", now: T, session: sid });
  let r = usageStop({ dir, now: T + 20_000, claudeDir: cfg });
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.match(r.lines[0], /e2e report adds the response that ran stop/);
  const log = () => fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const day = () => JSON.parse(fs.readFileSync(path.join(rdir, "usage.json"), "utf8")).runs;
  assert.equal(log()[0].pending, true);
  assert.equal(day()[0].pending, true);
  // Now the stop call's own response is on disk (inside the window), and a later one (the next step's) after it.
  fs.appendFileSync(t, jsonl([row(19, "b", U(1000, 20), [["k2", "Bash"]]), row(25, "c", U(9999, 9999))]));
  // --check writes nothing.
  runE2eReport({ dir, check: true, claudeDir: cfg });
  assert.equal(log()[0].pending, true);
  r = runE2eReport({ dir, claudeDir: cfg });
  assert.ok(r.lines.some((l) => /Finished 1 usage record/.test(l)), r.lines.join("\n"));
  for (const rec of [log()[0], day()[0]]) {
    assert.equal(rec.pending, undefined);
    assert.deepEqual(rec.tokens, { input: 1100, output: 30, cache_read: 0, cache_write: 0 });
    assert.deepEqual(rec.tool_calls, { total: 2, codedroid: 1, by_tool: { tap: 1 } });
    assert.equal(rec.models["claude-opus-5-5"].requests, 2);
    assert.equal(rec.wall_s, 20);
  }
  const page = fs.readFileSync(path.join(rdir, "REPORT.html"), "utf8");
  assert.ok(page.includes("1,130"), "the page shows the finished numbers");
  // A second report finishes nothing and does not touch either file.
  const files = [path.join(dir, "usage.jsonl"), path.join(rdir, "usage.json")];
  const past = new Date(2020, 0, 1);
  for (const f of files) fs.utimesSync(f, past, past);
  const before = files.map((f) => fs.readFileSync(f, "utf8"));
  r = runE2eReport({ dir, claudeDir: cfg });
  assert.ok(!r.lines.some((l) => /Finished/.test(l)));
  assert.deepEqual(files.map((f) => fs.readFileSync(f, "utf8")), before);
  for (const f of files) assert.equal(fs.statSync(f).mtimeMs, past.getTime(), `${f} not rewritten`);
  assert.deepEqual(stalePages(dir), []);
  // Nothing pending: a usage.jsonl that is a link is only read, so the report does not fail.
  const linked = path.join(tmp, "linked-done.jsonl");
  fs.renameSync(files[0], linked);
  fs.symlinkSync(linked, files[0]);
  assert.notEqual(runE2eReport({ dir, claudeDir: cfg }).code, 2);
}
// A pending record whose transcript is gone stays pending, and the report still runs; lines it cannot parse are kept.
{
  const dir = fresh();
  fs.cpSync(fixture, dir, { recursive: true });
  const rec = { step: "prd", started: at(0), ended: at(5), wall_s: 5, session: "55555555-0000-0000-0000-000000000000", tokens: { input: 1, output: 1, cache_read: 0, cache_write: 0 }, pending: true };
  fs.writeFileSync(path.join(dir, "usage.jsonl"), `${JSON.stringify(rec)}\nnot json\n`);
  const r = runE2eReport({ dir, claudeDir: path.join(tmp, "claude-none") });
  assert.notEqual(r.code, 2, r.lines.join("\n"));
  assert.equal(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8"), `${JSON.stringify(rec)}\nnot json\n`);
}
// A report folder's usage.json that is not JSON, or has no runs list, is left alone: the page lists it as a problem.
{
  const dir = fresh();
  fs.cpSync(fixture, dir, { recursive: true });
  for (const bad of ['{"other":1}', "{nope"]) {
    fs.writeFileSync(path.join(dir, "reports", "2025-12-01", "usage.json"), bad);
    const r = runE2eReport({ dir, claudeDir: path.join(tmp, "claude-none") });
    assert.notEqual(r.code, 2, r.lines.join("\n"));
    assert.equal(fs.readFileSync(path.join(dir, "reports", "2025-12-01", "usage.json"), "utf8"), bad);
  }
}
// A record pending under an unsafe session, or not pending, is never re-read; a finished unpriced model keeps its note.
{
  const dir = fresh();
  fs.cpSync(fixture, dir, { recursive: true });
  const cfg = path.join(tmp, "claude-note");
  const sid = "66666666-0000-0000-0000-000000000000";
  fs.mkdirSync(path.join(cfg, "projects", "p"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "projects", "p", `${sid}.jsonl`), jsonl([asst(1, "n", "claude-opus-4-1", U(3, 3)), asst(2, "m", "claude-opus-5-5", U(3, 3))]));
  const base = { step: "prd", started: at(0), ended: at(5), tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 } };
  // A transcript where an unsafe session id would lead (projects/p/../<id>.jsonl): never read.
  fs.writeFileSync(path.join(cfg, "projects", `${sid}.jsonl`), jsonl([asst(1, "evil", "claude-opus-5-5", U(777, 777))]));
  const recs = [{ ...base, session: sid, pending: true }, { ...base, session: `../${sid}`, pending: true }, { ...base, session: sid }, { ...base, session: sid, pending: "yes" }];
  fs.writeFileSync(path.join(dir, "usage.jsonl"), recs.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const r = runE2eReport({ dir, claudeDir: cfg });
  assert.ok(r.lines.includes("Finished 1 usage record with the response that ran stop."), r.lines.join("\n"));
  const out = fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(out[0].tokens.input, 6);
  assert.match(out[0].note, /no price for claude-opus-4-1/);
  assert.deepEqual(out.slice(1), recs.slice(1));
  // When a finish leaves every model priced, an old no-price note goes.
  fs.writeFileSync(path.join(cfg, "projects", "p", `${sid}.jsonl`), jsonl([asst(2, "m", "claude-opus-5-5", U(3, 3))]));
  fs.writeFileSync(path.join(dir, "usage.jsonl"), JSON.stringify({ ...base, session: sid, pending: true, note: "no price for x" }) + "\n");
  runE2eReport({ dir, claudeDir: cfg });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8")).note, undefined);
}
// usage.jsonl that is a link: the report refuses to write through it.
{
  const dir = fresh();
  fs.cpSync(fixture, dir, { recursive: true });
  const cfg = path.join(tmp, "claude-finish");
  const outside = path.join(tmp, "outside-finish.jsonl");
  const rec = { step: "prd", started: new Date(new Date(2026, 0, 2, 12).getTime()).toISOString(), ended: new Date(new Date(2026, 0, 2, 12).getTime() + 20_000).toISOString(), session: "44444444-0000-0000-0000-000000000000", pending: true };
  fs.writeFileSync(outside, JSON.stringify(rec) + "\n");
  fs.symlinkSync(outside, path.join(dir, "usage.jsonl"));
  const r = runE2eReport({ dir, claudeDir: cfg });
  assert.equal(r.code, 2);
  assert.match(r.lines[0], /usage\.jsonl/);
  assert.equal(fs.readFileSync(outside, "utf8"), JSON.stringify(rec) + "\n");
}

// --- the CLI: start/stop through the real binary, session from CLAUDE_CODE_SESSION_ID, config from CLAUDE_CONFIG_DIR
{
  const dir = fresh();
  const env = { ...process.env, HOME: tmp, CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_CODE_SESSION_ID: SID };
  const run = (...a) => spawnSync(process.execPath, [bin, "e2e", "usage", ...a], { encoding: "utf8", env, timeout: 10000 });
  let r = run("start", "verify", dir);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".usage-run.json"), "utf8")).session, SID);
  r = run("stop", dir);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /verify: /);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8")).step, "verify");
  assert.equal(run("stop", dir).status, 2);
  assert.equal(run("bogus", dir).status, 2);
  assert.equal(run("start").status, 2, "start needs a step");
  // Without CLAUDE_CONFIG_DIR the transcript is looked for under ~/.claude.
  const home = path.join(tmp, "home");
  fs.cpSync(claudeDir, path.join(home, ".claude"), { recursive: true });
  const { CLAUDE_CONFIG_DIR, ...rest } = env;
  const d2 = fresh();
  const run2 = (...a) => spawnSync(process.execPath, [bin, "e2e", "usage", ...a], { encoding: "utf8", env: { ...rest, HOME: home }, timeout: 10000 });
  assert.equal(run2("start", "run", d2).status, 0);
  assert.equal(run2("stop", d2).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d2, "usage.jsonl"), "utf8")).client, "claude-code");
}

// A call to a tool that does not exist (the client answers "No such tool available") is not a tool call; a
// call to a real tool that failed still is.
{
  const res = (id, text) => ({ type: "user", timestamp: at(2), message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: text }] } });
  const s = summarize([
    asst(1, "r1", "claude-opus-5-5", U(1, 1), [["g1", "mcp__plugin_codedroid_codedroid__find_x"], ["g2", "mcp__codedroid__tap"], ["g3", "Bash"]]),
    res("g1", "<tool_use_error>Error: No such tool available: mcp__plugin_codedroid_codedroid__find_x</tool_use_error>"),
    res("g2", "Error: nothing to tap at 10,10"),
    res("g3", [{ type: "image" }, { type: "text", text: "Error: No such tool available: Bash" }]),
    res("g2", undefined), // a result without content is not a refusal
    asst(3, "r2", "claude-opus-5-5", U(1, 1), [["g4", "Bash"], ["g5", "Grep"]]),
    { type: "user", timestamp: at(4), message: { content: [{ type: "tool_result", tool_use_id: "g4", content: "log: No such tool available" }] } }, // output, not an error
    { type: "assistant", timestamp: at(4), message: { content: [{ type: "tool_result", tool_use_id: "g5", is_error: true, content: "No such tool available" }] } }, // not a user entry
  ], { from: T0, to: T0 + 60_000 });
  assert.deepEqual(s.tool_calls, { total: 3, codedroid: 1, by_tool: { tap: 1 } });
}

// The first stop that writes a day's usage.json brings in the earlier steps of usage.jsonl that no report's
// usage.json holds yet, so the report page shows the whole chain, not only the step that ran last.
{
  const dir = fresh();
  usageStart({ dir, step: "old", now: T0 - 86_400_000 * 3, session: SID });
  const oldDay = localDay(T0 - 86_400_000 * 2);
  fs.mkdirSync(path.join(dir, "reports", oldDay), { recursive: true });
  usageStop({ dir, now: T0 - 86_400_000 * 2, claudeDir }); // in the old report already
  for (const step of ["explore", "prd"]) {
    usageStart({ dir, step, now: T0, session: SID });
    usageStop({ dir, now: T0 + 5_000, claudeDir });
  }
  const day = localDay(T0 + 30_000);
  fs.mkdirSync(path.join(dir, "reports", day), { recursive: true });
  fs.mkdirSync(path.join(dir, "reports", "2020-01-01"));
  fs.writeFileSync(path.join(dir, "reports", "2020-01-01", "usage.json"), "{}"); // no runs list: holds nothing
  fs.mkdirSync(path.join(dir, "reports", "2020-01-02"));
  fs.writeFileSync(path.join(dir, "reports", "2020-01-02", "usage.json"), JSON.stringify({ runs: [{ step: "hand-added" }] })); // a hand-added run
  fs.appendFileSync(path.join(dir, "usage.jsonl"), "cut off\n");
  usageStart({ dir, step: "run", now: T0, session: SID });
  usageStop({ dir, now: T0 + 30_000, claudeDir });
  const runs = () => JSON.parse(fs.readFileSync(path.join(dir, "reports", day, "usage.json"), "utf8")).runs.map((r) => r.step);
  assert.deepEqual(runs(), ["explore", "prd", "run"]);
  usageStart({ dir, step: "rerun", now: T0, session: SID });
  usageStop({ dir, now: T0 + 40_000, claudeDir });
  assert.deepEqual(runs(), ["explore", "prd", "run", "rerun"], "a later stop adds only itself");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "reports", oldDay, "usage.json"), "utf8")).runs.map((r) => r.step), ["old"]);
}

// The stop line names the files under the folder it was given, and says how many tokens were cache reads.
{
  const base = path.join(tmp, `case${n++}`);
  const dir = path.join(base, "CodeDroid-app", "e2e");
  fs.mkdirSync(path.join(dir, "reports", localDay(T0 + 1_000)), { recursive: true });
  const cfg = path.join(tmp, "cfg-cache");
  fs.mkdirSync(path.join(cfg, "projects", "p"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "projects", "p", `${SID}.jsonl`), jsonl([asst(0.5, "c1", "claude-opus-5-5", U(100, 10, 2000))]));
  usageStart({ dir, step: "prd", now: T0, session: SID });
  const r = usageStop({ dir, now: T0 + 1_000, claudeDir: cfg });
  assert.match(r.lines[0], /2,110 tokens \(2,000 of them cache reads\)/);
  assert.ok(r.lines[0].includes(`Saved to ${path.join(dir, "usage.jsonl")} and ${path.join(dir, "reports", localDay(T0 + 1_000), "usage.json")}.`), r.lines[0]);
  usageStart({ dir, step: "prd", now: T0, session: SID });
  assert.doesNotMatch(usageStop({ dir, now: T0 + 1_000, claudeDir }).lines[0], /cache reads/, "no cache reads, no note");
}

// A usage.jsonl without a final newline (a hand edit) gets the new record on its own line.
{
  const dir = fresh();
  fs.writeFileSync(path.join(dir, "usage.jsonl"), JSON.stringify({ step: "explore", started: at(0) }));
  usageStart({ dir, step: "prd", now: T0, session: null });
  usageStop({ dir, now: T0 + 1_000, claudeDir });
  assert.deepEqual(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).step), ["explore", "prd"]);
}

// An open-run file holding JSON that is not a run (null, a number) is no open run: exit 2, no throw.
for (const body of ["null", "3", "[]"]) {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, ".usage-run.json"), body);
  const r = usageStop({ dir, now: T0, claudeDir });
  assert.equal(r.code, 2, body);
  assert.match(r.lines[0], /No run is being recorded/);
  assert.ok(!fs.existsSync(path.join(dir, "usage.jsonl")));
}

// The record goes to the newest report folder made for a day the step ran on: one named for the start day when
// the step crosses local midnight, and a rerun's reports/<date>-<what>/.
{
  const local = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime();
  const dir = fresh();
  const mk = (f) => fs.mkdirSync(path.join(dir, "reports", f), { recursive: true });
  const steps = (f) => JSON.parse(fs.readFileSync(path.join(dir, "reports", f, "usage.json"), "utf8")).runs.map((r) => r.step);
  mk("2026-10-01"); // another day: never chosen
  usageStart({ dir, step: "run", now: local(29, 23, 40), session: null });
  mk("2026-11-29");
  mk("2026-12-25"); // made later, but dated after the stop day: not chosen
  usageStop({ dir, now: local(30, 0, 20), claudeDir });
  assert.deepEqual(steps("2026-11-29"), ["run"], "the run that crossed midnight is in the report it wrote");
  mk("2026-11-30"); // an earlier report the same day: the newer rerun folder wins
  usageStart({ dir, step: "rerun", now: local(30, 10), session: null });
  mk("2026-11-30-smoke");
  usageStop({ dir, now: local(30, 11), claudeDir });
  assert.deepEqual(steps("2026-11-30-smoke"), ["rerun"], "a rerun's cost is on its own report");
  for (const f of ["2026-10-01", "2026-12-25", "2026-11-30"]) assert.ok(!fs.existsSync(path.join(dir, "reports", f, "usage.json")), f);
  // A later full run's report brings in the records no report holds.
  usageStart({ dir, step: "rerun", now: local(31, 9), session: null });
  usageStop({ dir, now: local(31, 9, 30), claudeDir }); // no report folder for Dec 1 yet: log only
  fs.mkdirSync(path.join(dir, "reports", "notes")); // not a report folder: ignored
  usageStart({ dir, step: "run", now: local(31, 10), session: null });
  mk("2026-12-01");
  usageStop({ dir, now: local(31, 11), claudeDir });
  assert.deepEqual(steps("2026-12-01"), ["rerun", "run"]);
}
// A report path that is a file is not chosen.
{
  const dir = fresh();
  fs.mkdirSync(path.join(dir, "reports"));
  fs.writeFileSync(path.join(dir, "reports", localDay(T0)), "not a folder");
  usageStart({ dir, step: "run", now: T0, session: null });
  const r = usageStop({ dir, now: T0 + 1_000, claudeDir });
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.doesNotMatch(r.lines[0], /reports/);
}

// A response that made several model calls (usage.iterations, real shape): the top level sums the main model's
// calls but its cache-write split holds only the first, and an advisor call on another model is not in it at all.
{
  const it = (type, input, output, read, w5, w1, model) => ({ ...U(input, output, read, w5, w1), type, ...(model ? { model } : {}) });
  const usage = {
    input_tokens: 4, output_tokens: 1001, cache_read_input_tokens: 491695, cache_creation_input_tokens: 8240,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 6917 },
    iterations: [it("message", 2, 540, 242389, 0, 6917), it("advisor_message", 248224, 3371, 0, 0, 0, "claude-fable-5-2"), it("message", 2, 461, 249306, 1323, 0)],
  };
  const s = summarize([asst(1, "i1", "claude-opus-5-5", usage)], { from: T0, to: T0 + 60_000 });
  const { usd: ou, ...opus } = s.models["claude-opus-5-5"];
  assert.deepEqual(opus, { requests: 1, input: 4, output: 1001, cache_read: 491695, cache_write_5m: 1323, cache_write_1h: 6917 });
  const { usd: fu, ...fable } = s.models["claude-fable-5-2"];
  assert.deepEqual(fable, { requests: 1, input: 248224, output: 3371, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 });
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
  close(ou, (4 * 4 + 1001 * 20 + 491695 * 0.2 + 1323 * 1.25 * 4 + 6917 * 2 * 4) / 1e6);
  close(fu, (248224 * 8 + 3371 * 40) / 1e6);
  assert.equal(s.requests, 2);
  assert.deepEqual(s.tokens, { input: 248228, output: 4372, cache_read: 491695, cache_write: 8240 });
  // An advisor call without a model is counted on the response's model; a fast response bills its own calls at 2x.
  const fast = summarize([asst(1, "i2", "claude-opus-5-5", { ...U(1, 1), speed: "fast", iterations: [it("message", 1, 1, 0, 0, 0), it("advisor_message", 10, 0, 0, 0, 0)] })], { from: T0, to: T0 + 60_000 });
  assert.equal(fast.models["claude-opus-5-5"].input, 11);
  assert.equal(fast.models["claude-opus-5-5"].requests, 2, "the advisor call is a request of its own");
  close(fast.models["claude-opus-5-5"].usd, (2 * (1 * 4 + 1 * 20) + 10 * 4) / 1e6);
}
// Without iterations, a cache-write split smaller than the total puts the rest in the 5-minute bucket; a split
// larger than the total is kept as it is.
{
  const short = { ...U(0, 0), cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 60 } };
  const long = { ...U(0, 0), cache_creation_input_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 0 } };
  const m = summarize([asst(1, "s1", "claude-opus-5-5", short), asst(2, "s2", "claude-opus-5-5", long)], { from: T0, to: T0 + 60_000 }).models["claude-opus-5-5"];
  assert.equal(m.cache_write_1h, 60);
  assert.equal(m.cache_write_5m, 40 + 20);
}
// A second full run the same day reuses reports/<date>/ after a rerun made <date>-smoke: its cost goes to the
// folder it wrote in, not the folder made most recently.
{
  const local = (h) => new Date(2026, 10, 30, h).getTime();
  const dir = fresh();
  const mk = (f) => fs.mkdirSync(path.join(dir, "reports", f), { recursive: true });
  const steps = (f) => JSON.parse(fs.readFileSync(path.join(dir, "reports", f, "usage.json"), "utf8")).runs.map((r) => r.step);
  usageStart({ dir, step: "run", now: local(9), session: null }); mk("2026-11-30"); usageStop({ dir, now: local(10), claudeDir });
  usageStart({ dir, step: "rerun", now: local(11), session: null }); mk("2026-11-30-smoke"); usageStop({ dir, now: local(12), claudeDir });
  usageStart({ dir, step: "run", now: local(14), session: null });
  fs.writeFileSync(path.join(dir, "reports", "2026-11-30", "REPORT.md"), "# the second run\n");
  usageStop({ dir, now: local(15), claudeDir });
  assert.deepEqual(steps("2026-11-30"), ["run", "run"]);
  assert.deepEqual(steps("2026-11-30-smoke"), ["rerun"]);
}
// An open run whose start is not a time is no open run: exit 2, nothing saved.
for (const started of ["yesterday", 2026]) {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, ".usage-run.json"), JSON.stringify({ step: "run", started }));
  const r = usageStop({ dir, now: T0, claudeDir });
  assert.equal(r.code, 2, String(started));
  assert.ok(!fs.existsSync(path.join(dir, "usage.jsonl")));
}
// Stops of one open run at the same time (a retry over a slow stop) save it once.
{
  const { spawn } = await import("node:child_process");
  const dir = fresh();
  const env = { ...process.env, HOME: tmp, CLAUDE_CONFIG_DIR: claudeDir, CLAUDE_CODE_SESSION_ID: "" };
  const run = (...a) => new Promise((res) => spawn(process.execPath, [bin, "e2e", "usage", ...a], { env }).on("close", res));
  for (let i = 0; i < 8; i++) {
    fs.rmSync(path.join(dir, "usage.jsonl"), { force: true });
    await run("start", "run", dir);
    const codes = await Promise.all([run("stop", dir), run("stop", dir), run("stop", dir)]);
    assert.equal(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim().split("\n").length, 1, `trial ${i}`);
    assert.deepEqual(codes.sort(), [0, 2, 2]);
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith(".usage-run")), []);
  }
}

// A response written as one entry per content block (Claude Code 2.1.209-2.1.304 subagent transcripts): the early
// entries carry streaming usage, only the last the final one; the last entry of a requestId counts.
{
  const base = { input_tokens: 2, cache_read_input_tokens: 50000, cache_creation_input_tokens: 4300, cache_creation: { ephemeral_5m_input_tokens: 4300, ephemeral_1h_input_tokens: 0 } };
  const e = (s, out, tool) => ({ type: "assistant", requestId: "p1", timestamp: at(s), message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: tool, name: "Bash", input: {} }], usage: { ...base, output_tokens: out } } });
  const s = summarize([e(1, 1, "b1"), e(2, 1, "b2"), e(3, 316, "b3")], { from: T0, to: T0 + 60_000 });
  assert.equal(s.requests, 1);
  assert.equal(s.tokens.output, 316);
  assert.equal(s.tokens.cache_read, 50000);
  assert.equal(s.tool_calls.total, 3);
}
// A subagent the session ran whose transcript sits under another session's folder is counted, once.
{
  const cfg = path.join(tmp, "claude-moved");
  const p = path.join(cfg, "projects", "p");
  fs.mkdirSync(path.join(p, "0-other", "subagents"), { recursive: true });
  fs.mkdirSync(path.join(p, SID, "subagents"), { recursive: true });
  const row = (rid, s, out) => asst(s, rid, "claude-opus-5-5", U(10, out));
  fs.writeFileSync(path.join(p, `${SID}.jsonl`), jsonl([
    row("m1", 1, 100),
    { type: "user", timestamp: at(9), message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "done" }] }, toolUseResult: { status: "completed", agentId: "a1" } },
    { type: "user", timestamp: at(9), toolUseResult: { agentId: "own" } },
    { type: "user", timestamp: at(9), toolUseResult: { agentId: "gone" } }, // no transcript anywhere
  ]));
  fs.writeFileSync(path.join(p, "0-other", "subagents", "agent-a1.jsonl"), jsonl([row("s1", 5, 5000)]));
  fs.writeFileSync(path.join(p, "0-other", "subagents", "agent-other.jsonl"), jsonl([row("s9", 5, 9999)])); // not this session's
  fs.writeFileSync(path.join(p, SID, "subagents", "agent-own.jsonl"), jsonl([row("s2", 6, 20)]));
  fs.writeFileSync(path.join(p, "0-other", "subagents", "agent-own.jsonl"), jsonl([row("s3", 6, 7777)])); // same name elsewhere: the own one wins
  const dir = fresh();
  usageStart({ dir, step: "run", now: T0, session: SID });
  usageStop({ dir, now: T0 + 60_000, claudeDir: cfg });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim()).tokens.output, 5120);
}
// The report folder is the one whose files the step changed last: an in-place edit of a rerun folder's REPORT.md
// counts, while the pages `e2e report` writes (REPORT.html, by rename) and usage.json do not.
{
  const local = (h) => new Date(2026, 10, 30, h).getTime();
  const dir = fresh();
  const R = (...f) => path.join(dir, "reports", ...f);
  const page = (f) => { fs.writeFileSync(`${f}.tmp`, "<html>"); fs.renameSync(`${f}.tmp`, f); };
  const steps = (f) => JSON.parse(fs.readFileSync(R(f, "usage.json"), "utf8")).runs.map((r) => r.step);
  fs.mkdirSync(R("2026-11-30"), { recursive: true });
  usageStart({ dir, step: "run", now: local(9), session: null }); fs.writeFileSync(R("2026-11-30", "REPORT.md"), "run"); usageStop({ dir, now: local(10), claudeDir });
  page(R("2026-11-30", "REPORT.html"));
  usageStart({ dir, step: "rerun", now: local(11), session: null }); fs.mkdirSync(R("2026-11-30-maintain")); fs.writeFileSync(R("2026-11-30-maintain", "REPORT.md"), "a"); usageStop({ dir, now: local(12), claudeDir });
  page(R("2026-11-30", "REPORT.html"));
  usageStart({ dir, step: "rerun", now: local(13), session: null });
  fs.writeFileSync(R("2026-11-30-maintain", "REPORT.md"), "b"); // in place
  page(R("2026-11-30", "REPORT.html")); // a report in the middle of the step
  usageStop({ dir, now: local(14), claudeDir });
  assert.deepEqual(steps("2026-11-30"), ["run"]);
  assert.deepEqual(steps("2026-11-30-maintain"), ["rerun", "rerun"]);
  // A file in a subfolder counts too (screenshots).
  usageStart({ dir, step: "run", now: local(15), session: null });
  fs.mkdirSync(R("2026-11-30", "shots"), { recursive: true });
  fs.writeFileSync(R("2026-11-30", "shots", "a.png"), "x");
  fs.writeFileSync(R("2026-11-30", "shots", "a.png"), "y");
  page(R("2026-11-30-maintain", "x.html"));
  usageStop({ dir, now: local(16), claudeDir });
  assert.deepEqual(steps("2026-11-30"), ["run", "run"]);
}

// Workflow agents' transcripts sit deeper, under <session>/subagents/workflows/<id>/: they count too.
{
  const cfg = path.join(tmp, "claude-wf");
  const wf = path.join(cfg, "projects", "p", SID, "subagents", "workflows", "wf_1");
  fs.mkdirSync(wf, { recursive: true });
  fs.writeFileSync(path.join(cfg, "projects", "p", `${SID}.jsonl`), jsonl([asst(1, "w0", "claude-opus-5-5", U(1, 10))]));
  fs.writeFileSync(path.join(wf, "agent-w1.jsonl"), jsonl([asst(2, "w1", "claude-opus-5-5", U(1, 300))]));
  fs.writeFileSync(path.join(wf, "notes.txt"), "not a transcript");
  const dir = fresh();
  usageStart({ dir, step: "run", now: T0, session: SID });
  usageStop({ dir, now: T0 + 60_000, claudeDir: cfg });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "usage.jsonl"), "utf8").trim()).tokens.output, 310);
}
// A <synthetic> error entry logged after a response's real entries, under its requestId, does not erase it.
{
  const s = summarize([asst(1, "y1", "claude-opus-5-5", U(5, 500, 75000)), asst(2, "y1", "<synthetic>", U(0, 0))], { from: T0, to: T0 + 60_000 });
  assert.equal(s.tokens.output, 500);
  assert.equal(s.requests, 1);
}
// A report folder stop cannot fully read (a locked subfolder, a file renamed away while it looks) is no crash:
// the run is still saved to it.
{
  const dir = fresh();
  const day = localDay(T0);
  const locked = path.join(dir, "reports", day, "locked");
  const noSearch = path.join(dir, "reports", day, "listable");
  fs.mkdirSync(locked, { recursive: true });
  fs.mkdirSync(noSearch);
  fs.writeFileSync(path.join(noSearch, "a.png"), "x");
  fs.chmodSync(locked, 0);
  fs.chmodSync(noSearch, 0o444); // listable, but its files cannot be looked at
  usageStart({ dir, step: "run", now: T0, session: null });
  const r = usageStop({ dir, now: T0 + 1_000, claudeDir });
  fs.chmodSync(locked, 0o755);
  fs.chmodSync(noSearch, 0o755);
  assert.equal(r.code, 0, r.lines.join("\n"));
  assert.ok(fs.existsSync(path.join(dir, "reports", day, "usage.json")));
  // Another process saving files there by temp file and rename, and making and removing a report folder, while stops run.
  const { spawn } = await import("node:child_process");
  const page = path.join(dir, "reports", day, "REPORT.html");
  const writer = spawn(process.execPath, ["-e", `const fs=require("fs");const gone=${JSON.stringify(path.join(dir, "reports", `${day}-gone`))};for(;;){fs.writeFileSync(${JSON.stringify(page + ".tmp-1")},"x");fs.renameSync(${JSON.stringify(page + ".tmp-1")},${JSON.stringify(page)});fs.mkdirSync(gone);fs.rmdirSync(gone);}`]);
  await new Promise((res) => setTimeout(res, 200));
  try {
    for (let i = 0; i < 300; i++) {
      usageStart({ dir, step: "run", now: T0, session: null });
      const s = usageStop({ dir, now: T0 + 1_000, claudeDir });
      assert.equal(s.code, 0, s.lines.join("\n"));
    }
  } finally { writer.kill(); }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("e2e-usage: all passed");
