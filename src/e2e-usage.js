/**
 * `codedroid-mcp e2e usage start <step> [dir]` / `e2e usage stop [dir]`: what one run of an app-e2e step cost.
 *
 * start notes the step, the time and the Claude Code session (CLAUDE_CODE_SESSION_ID) in <dir>/.usage-run.json.
 * stop reads that session's transcript and its subagents' (<config>/projects/<project>/<session>.jsonl and every
 * .jsonl below <session>/subagents, workflow agents included) between the two times, and saves one record: wall
 * time, tokens per model, an estimated $ from the prices below, and tool calls. It is appended to <dir>/usage.jsonl and added to the
 * usage.json of the report folder the step wrote in (see reportDir), which the report page shows.
 * Phone-side credits (run_task) are not counted: get_task does not return them.
 * Claude Code writes a response to the transcript only after its tool calls return, so the response that runs
 * `stop` is not there yet: stop marks its record `pending`, and finishUsage (run by `e2e report`) counts the
 * same window again once it is, in usage.jsonl and every reports/<day>/usage.json.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { escapesRoot, notRegular } from "./e2e-write.js";

// $ per million tokens, Anthropic first-party rates. A cache write costs 1.25x input (5-minute) or 2x (1-hour).
// ponytail: a hand-kept table; a model missing here makes the $ estimate null, never too low. Add rows as models ship.
export const PRICES_AS_OF = "2026-11-03";
const PRICES = {
  "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01 },
};
const RUN = ".usage-run.json";
const LOG = "usage.jsonl";
const STEP = /^[A-Za-z0-9._-]{1,40}$/;
const SESSION = /^[A-Za-z0-9-]{1,64}$/;

/** YYYY-MM-DD in local time, the way report folders are named. */
export function localDay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** "45 s" under 90 seconds, else whole minutes. */
export const duration = (s) => (s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`);
export const tokenSum = (t) => (t ? t.input + t.output + t.cache_read + t.cache_write : 0);

/** Totals of transcript entries timed within [from, to]: one count per API response (requestId), per model. */
export function summarize(entries, { from, to }) {
  const models = {};
  const tools = new Map();
  const unpriced = new Set();
  const missing = new Set(); // calls the client refused because no such tool exists: not tool calls
  for (const e of entries) {
    if (e?.type !== "user" || !Array.isArray(e.message?.content)) continue;
    for (const c of e.message.content) {
      const text = typeof c?.content === "string" ? c.content : Array.isArray(c?.content) ? c.content.map((x) => x?.text ?? "").join("") : "";
      if (c?.type === "tool_result" && c.is_error && text.includes("No such tool available")) missing.add(c.tool_use_id);
    }
  }
  // A response can be logged as several entries; older Claude Code wrote one per content block, with streaming
  // usage on all but the last. The last entry of a requestId holds the response's usage.
  const responses = [];
  const last = new Map();
  for (const e of entries) {
    if (e?.type !== "assistant" || !e.message) continue;
    const t = Date.parse(e.timestamp);
    if (!(t >= from && t <= to)) continue;
    for (const c of Array.isArray(e.message.content) ? e.message.content : []) {
      if (c?.type === "tool_use" && typeof c.name === "string") tools.set(c.id ?? `${e.requestId}:${tools.size}`, c.name);
    }
    if (e.message.model === "<synthetic>") continue; // a client-side error entry, sometimes under a real response's requestId
    const key = e.requestId ?? e.message.id;
    if (key) last.set(key, e);
    else responses.push(e);
  }
  for (const e of [...responses, ...last.values()]) {
    const model = String(e.message.model ?? "unknown").replace(/\[.*\]$/, "");
    const u = e.message.usage;
    if (!u) continue;
    // A response that made several model calls lists them in usage.iterations: the top level sums only the
    // response model's calls, its cache-write split only the first, and an advisor call is not in it at all.
    const calls = Array.isArray(u.iterations) && u.iterations.length ? u.iterations : [u];
    const touched = new Set();
    for (const c of calls) {
      const advisor = c !== u && c?.type !== "message";
      const cm = advisor && typeof c.model === "string" ? c.model.replace(/\[.*\]$/, "") : model;
      const m = (models[cm] ??= { requests: 0, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, usd: 0 });
      if (!touched.has(cm) || advisor) m.requests++;
      touched.add(cm);
      const split = c?.cache_creation;
      const total = Number(c?.cache_creation_input_tokens) || 0;
      const w1 = Number(split?.ephemeral_1h_input_tokens) || 0;
      const w5 = Math.max(Number(split?.ephemeral_5m_input_tokens) || 0, total - w1); // a split short of the total: the rest is 5-minute
      const add = { input: Number(c?.input_tokens) || 0, output: Number(c?.output_tokens) || 0, cache_read: Number(c?.cache_read_input_tokens) || 0, cache_write_5m: w5, cache_write_1h: w1 };
      for (const k of Object.keys(add)) m[k] += add[k];
      const p = PRICES[cm];
      if (!p) { unpriced.add(cm); m.usd = null; continue; }
      const fast = !advisor && u.speed === "fast" ? 2 : 1;
      m.usd += (fast * (add.input * p.input + add.output * p.output + add.cache_read * p.cache_read + w5 * 1.25 * p.input + w1 * 2 * p.input)) / 1e6;
    }
  }
  const all = Object.values(models);
  const sum = (k) => all.reduce((a, m) => a + m[k], 0);
  const byTool = {};
  let codedroid = 0;
  for (const id of missing) tools.delete(id);
  for (const name of tools.values()) {
    const parts = name.split("__");
    if (parts[0] !== "mcp" || parts.length < 3 || !/codedroid/i.test(parts[1])) continue;
    codedroid++;
    byTool[parts.at(-1)] = (byTool[parts.at(-1)] ?? 0) + 1;
  }
  return {
    requests: sum("requests"),
    models,
    tokens: { input: sum("input"), output: sum("output"), cache_read: sum("cache_read"), cache_write: sum("cache_write_5m") + sum("cache_write_1h") },
    usd_estimate: unpriced.size ? null : all.reduce((a, m) => a + m.usd, 0),
    unpriced: [...unpriced],
    tool_calls: { total: tools.size, codedroid, by_tool: byTool },
  };
}

/** The session's transcript files: the main one and its subagents'. Empty when none is found. */
function transcripts(claudeDir, session) {
  const projects = path.join(claudeDir, "projects");
  let dirs;
  try { dirs = fs.readdirSync(projects); } catch { return []; }
  for (const d of dirs) {
    const main = path.join(projects, d, `${session}.jsonl`);
    if (!fs.existsSync(main)) continue;
    const sub = path.join(projects, d, session, "subagents");
    // subagents/*.jsonl, and a workflow's agents under subagents/workflows/<id>/
    let subs = [];
    try { subs = fs.readdirSync(sub, { recursive: true }).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(sub, f)); } catch { /* no subagents */ }
    // A subagent the session ran can have its transcript under another session's folder: find the ones its
    // tool results name (toolUseResult.agentId) that are not among its own.
    const own = new Set(subs.map((f) => path.basename(f)));
    const want = new Set();
    let text = "";
    try { text = fs.readFileSync(main, "utf8"); } catch { /* unreadable: reading the entries reports it */ }
    for (const m of text.matchAll(/"agentId":"([^"]+)"/g)) if (!own.has(`agent-${m[1]}.jsonl`)) want.add(`agent-${m[1]}.jsonl`);
    if (want.size) {
      for (const pd of dirs) {
        let sessions = [];
        try { sessions = fs.readdirSync(path.join(projects, pd)); } catch { continue; }
        for (const s of sessions) {
          const sd = path.join(projects, pd, s, "subagents");
          let names = [];
          try { names = fs.readdirSync(sd); } catch { continue; }
          for (const f of names) if (want.delete(f)) subs.push(path.join(sd, f));
        }
      }
    }
    return [main, ...subs];
  }
  return [];
}

function readEntries(files) {
  const out = [];
  for (const f of files) {
    for (const line of fs.readFileSync(f, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* a line cut off while it was being written */ }
    }
  }
  return out;
}

const folder = (dir) => (fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? fs.realpathSync(dir) : null);

/** Write `text` to `full` through a temp file and a rename, never through a link or outside root. */
function safeWrite(root, full, text, { append = false } = {}) {
  if (escapesRoot(root, full) || notRegular(full)) throw new Error(`${path.relative(root, full)} is a link, not a regular file, or leads outside ${root}`);
  let body = text;
  if (append && fs.existsSync(full)) {
    const old = fs.readFileSync(full, "utf8");
    body = (old && !old.endsWith("\n") ? `${old}\n` : old) + text; // a hand edit may drop the last newline
  }
  const tmp = `${full}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, body, { flag: "wx" });
  fs.renameSync(tmp, full);
}

export function usageStart({ dir, step, now = Date.now(), session = process.env.CLAUDE_CODE_SESSION_ID }) {
  if (!step || !STEP.test(step)) return { code: 2, lines: ["Usage: codedroid-mcp e2e usage start <step> [dir]: the step is a word such as explore, prd, cujs, testcases, verify, run or rerun"] };
  const root = folder(dir);
  if (!root) return { code: 2, lines: [`No such folder: ${dir}`] };
  const lines = [];
  const full = path.join(root, RUN);
  try {
    const open = JSON.parse(fs.readFileSync(full, "utf8"));
    lines.push(`Dropped the unfinished ${open.step} run started ${open.started}.`);
  } catch { /* none open */ }
  const run = { step, started: new Date(now).toISOString(), session: session && SESSION.test(session) ? session : null };
  try { safeWrite(root, full, JSON.stringify(run) + "\n"); } catch (e) { return { code: 2, lines: [`Cannot write ${RUN}: ${e.code ?? e.message}`] }; }
  lines.push(`Recording ${step}${run.session ? "" : " (no Claude Code session: time only)"}. Run \`codedroid-mcp e2e usage stop\` when the step ends.`);
  return { code: 0, lines };
}

const defaultClaudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

/** Fill a record's token fields from the transcript entries of its window. */
function fill(rec, entries) {
  const s = summarize(entries, { from: Date.parse(rec.started), to: Date.parse(rec.ended) });
  Object.assign(rec, { tokens: s.tokens, usd_estimate: s.usd_estimate, tool_calls: s.tool_calls, models: s.models, prices_as_of: PRICES_AS_OF });
  if (s.unpriced.length) rec.note = `no price for ${s.unpriced.join(", ")}: no $ estimate`;
  else delete rec.note;
}

/**
 * Count pending records again, now that the response that ran stop is in the transcript: usage.jsonl and every
 * reports/<day>/usage.json under root (a real path). A record whose transcript is gone stays pending; a file it
 * cannot parse is left as it is. Returns how many records of usage.jsonl it finished; throws when it cannot write.
 */
export function finishUsage({ root, claudeDir = defaultClaudeDir() }) {
  const cache = new Map();
  const finish = (rec) => {
    if (rec?.pending !== true || typeof rec.session !== "string" || !SESSION.test(rec.session)) return false;
    if (!cache.has(rec.session)) {
      let entries = null;
      try { const files = transcripts(claudeDir, rec.session); if (files.length) entries = readEntries(files); } catch { /* unreadable: stays pending */ }
      cache.set(rec.session, entries);
    }
    const entries = cache.get(rec.session);
    if (!entries) return false;
    fill(rec, entries);
    delete rec.pending;
    return true;
  };
  let finished = 0;
  const log = path.join(root, LOG);
  if (fs.lstatSync(log, { throwIfNoEntry: false })) {
    let changed = false;
    const lines = fs.readFileSync(log, "utf8").split("\n").map((l) => {
      let rec;
      try { rec = JSON.parse(l); } catch { return l; }
      if (!finish(rec)) return l;
      changed = true;
      finished++;
      return JSON.stringify(rec);
    });
    if (changed) safeWrite(root, log, lines.join("\n"));
  }
  const reports = path.join(root, "reports");
  let days = [];
  try { if (fs.lstatSync(reports).isDirectory()) days = fs.readdirSync(reports); } catch { /* no reports */ }
  for (const d of days) {
    const full = path.join(reports, d, "usage.json");
    try { if (!fs.lstatSync(full).isFile()) continue; } catch { continue; } // none there, or reports/<d> is a file
    let doc;
    try { doc = JSON.parse(fs.readFileSync(full, "utf8")); } catch { continue; }
    if (!Array.isArray(doc?.runs)) continue;
    if (doc.runs.map(finish).some(Boolean)) safeWrite(root, full, JSON.stringify(doc, null, 2) + "\n");
  }
  return finished;
}

/**
 * The records of usage.jsonl other than `rec` (its last line) that no reports/<day>/usage.json holds yet: a new
 * day's usage.json starts with them, so its page shows the steps that ran before the report folder existed.
 */
function unreported(root, rec) {
  const key = (r) => `${r?.step}@${r?.started}`;
  const held = new Set([key(rec)]);
  const reports = path.join(root, "reports");
  for (const d of fs.readdirSync(reports)) {
    try { for (const r of JSON.parse(fs.readFileSync(path.join(reports, d, "usage.json"), "utf8")).runs ?? []) held.add(key(r)); } catch { /* none or unreadable */ }
  }
  const out = [];
  for (const l of fs.readFileSync(path.join(root, LOG), "utf8").split("\n")) {
    let r;
    try { r = JSON.parse(l); } catch { continue; }
    if (!held.has(key(r))) out.push(r);
  }
  return out;
}

/** When a file in a report folder (or below it) last changed, leaving out what `e2e report` and stop write there. */
function changed(dir) {
  let t = 0;
  let list = [];
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return t; } // unreadable: nothing to go by
  for (const d of list) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) t = Math.max(t, changed(full));
    else if (d.isFile() && !d.name.endsWith(".html") && d.name !== "usage.json") {
      try { t = Math.max(t, fs.lstatSync(full).mtimeMs); } catch { /* renamed away meanwhile, or not readable */ }
    }
  }
  return t;
}

const REPORT_DIR = /^(\d{4}-\d{2}-\d{2})(-.+)?$/;

/**
 * The report folder a step's record belongs in: of the reports/<date>/ and reports/<date>-<what>/ (a rerun's) dated
 * between the step's start and stop days, the one with the file changed last (see changed), so a step that crosses
 * midnight still finds its report and a second run that edits an existing folder wins over a newer one. Null if none.
 */
function reportDir(root, from, now) {
  const lo = localDay(from), hi = localDay(now);
  let names = [];
  try { names = fs.readdirSync(path.join(root, "reports")); } catch { /* no reports */ }
  let best = null, newest = -Infinity;
  for (const name of names) {
    const d = REPORT_DIR.exec(name)?.[1];
    if (!d || d < lo || d > hi) continue;
    const full = path.join(root, "reports", name);
    if (!fs.lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) continue;
    const t = changed(full);
    if (t >= newest) { best = name; newest = t; }
  }
  return best;
}

export function usageStop({ dir, now = Date.now(), claudeDir = defaultClaudeDir() }) {
  const root = folder(dir);
  if (!root) return { code: 2, lines: [`No such folder: ${dir}`] };
  const runFile = path.join(root, RUN);
  // Claim the open run by renaming it, so of two stops at once only one saves it; put it back on a failure.
  const claimed = `${runFile}.stop-${process.pid}`;
  let run, from;
  try {
    run = JSON.parse(fs.readFileSync(runFile, "utf8"));
    from = Date.parse(run?.started);
    if (typeof run.started !== "string" || !Number.isFinite(from)) throw new Error("not a run");
    fs.renameSync(runFile, claimed);
  } catch { return { code: 2, lines: [`No run is being recorded in ${dir}: run \`codedroid-mcp e2e usage start <step>\` first.`] }; }
  const fail = (line) => {
    try { fs.linkSync(claimed, runFile); } catch { /* a new start took its place: keep that one */ }
    fs.rmSync(claimed, { force: true });
    return { code: 2, lines: [line] };
  };
  const session = typeof run.session === "string" && SESSION.test(run.session) ? run.session : null;
  const rec = { step: String(run.step), started: run.started, ended: new Date(now).toISOString(), wall_s: Math.max(0, Math.round((now - from) / 1000)), session, client: session ? "claude-code" : null };
  const files = session ? transcripts(claudeDir, session) : [];
  if (files.length) {
    let entries;
    try { entries = readEntries(files); } catch (e) { return fail(`Cannot read the transcript: ${e.code ?? e.message}`); }
    fill(rec, entries);
    rec.pending = true;
  } else {
    Object.assign(rec, { tokens: null, usd_estimate: null, tool_calls: null, note: session ? `transcript not found for session ${session} under ${claudeDir}` : "no Claude Code session: wall time only" });
  }

  const saved = [path.join(dir, LOG)];
  try { safeWrite(root, path.join(root, LOG), JSON.stringify(rec) + "\n", { append: true }); } catch (e) { return fail(`Cannot write ${LOG}: ${e.code ?? e.message}`); }
  fs.rmSync(claimed, { force: true });
  const day = reportDir(root, from, now);
  if (day) {
    const full = path.join(root, "reports", day, "usage.json");
    let doc;
    try {
      doc = fs.existsSync(full) ? JSON.parse(fs.readFileSync(full, "utf8")) : { runs: unreported(root, rec) };
      if (!Array.isArray(doc?.runs)) throw new Error("it has no runs list");
    } catch (e) {
      return { code: 2, lines: [`Saved to ${saved[0]}, but reports/${day}/usage.json is not readable (${e.message}): fix or remove it, then add this run from the last line of ${LOG}.`] };
    }
    doc.runs.push(rec);
    try { safeWrite(root, full, JSON.stringify(doc, null, 2) + "\n"); } catch (e) { return { code: 2, lines: [`Saved to ${saved[0]}, but cannot write reports/${day}/usage.json: ${e.code ?? e.message}`] }; }
    saved.push(path.join(dir, "reports", day, "usage.json"));
  }
  const cost = rec.tokens ? `, ${rec.tool_calls.codedroid} CodeDroid tool calls, ${tokenSum(rec.tokens).toLocaleString("en-US")} tokens${rec.tokens.cache_read ? ` (${rec.tokens.cache_read.toLocaleString("en-US")} of them cache reads)` : ""}, ${rec.usd_estimate === null ? "no $ estimate" : `$${rec.usd_estimate.toFixed(4)} estimated`}` : ` (${rec.note})`;
  const later = rec.pending ? " The next e2e report adds the response that ran stop." : "";
  return { code: 0, lines: [`${rec.step}: ${duration(rec.wall_s)}${cost}. Saved to ${saved.join(" and ")}.${later}`] };
}
