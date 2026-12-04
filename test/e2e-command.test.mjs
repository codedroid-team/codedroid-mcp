/**
 * `codedroid-mcp e2e report`: the real binary on copies of test/fixtures/e2e-sample.
 * It writes only inside the folder, and never touches the daemon, a port or the HOME directory.
 *
 * Run: node test/e2e-command.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readE2e } from "../src/e2e-model.js";
import { quality } from "../src/e2e-quality.js";

const fixture = new URL("./fixtures/e2e-sample", import.meta.url).pathname;
const bin = new URL("../src/index.js", import.meta.url).pathname;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-cmd-"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-cmd-home-"));
let n = 0;
const copy = (edit) => {
  const dir = path.join(root, `case${n++}`, "e2e");
  fs.mkdirSync(path.dirname(dir));
  fs.cpSync(fixture, dir, { recursive: true });
  edit?.(dir);
  return dir;
};
const run = (...args) => {
  const t = Date.now();
  const r = spawnSync(process.execPath, [bin, "e2e", ...args], {
    encoding: "utf8", timeout: 10000, env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.ok(Date.now() - t < 3000, "finishes quickly: no daemon, no phone");
  return r;
};
const listing = (dir) => fs.readdirSync(dir, { recursive: true }).sort();
const subst = (dir, file, from, to) => {
  const p = path.join(dir, file);
  assert.ok(fs.readFileSync(p, "utf8").includes(from), `${file} has ${from}`);
  fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace(from, to));
};

// Fixture: exit 0, seven files written, headline counts, path of QUALITY.html last.
const dir = copy();
const parent = path.dirname(dir);
const parentBefore = listing(parent);
const model = readE2e(dir);
const q = quality(model);
const before = listing(dir);
let r = run("report", dir);
assert.equal(r.status, 0, r.stdout + r.stderr);
const written = listing(dir).filter((f) => !before.includes(f)).sort();
assert.deepEqual(written, ["PRD.html", "CUJs.html", "QUALITY.html", "QUALITY.md", "TESTCASES.html", "quality.json", "reports/2026-01-02/REPORT.html"].sort());
const lines = r.stdout.trimEnd().split("\n");
assert.ok(lines[0].includes(`${q.capabilities.total} controls`), lines[0]);
assert.ok(lines[0].includes(`${q.cases.total} cases`), lines[0]);
assert.equal(lines[1], "Last report reports/2026-01-02/REPORT.md: 4 passed, 1 failed, 1 not run; 2 of 4 requirements passing.");
assert.ok(!run("report", copy((d) => fs.rmSync(path.join(d, "reports"), { recursive: true }))).stdout.includes("Last report"), "no report, no results line");
assert.equal(lines.at(-1), `Open ${path.resolve(dir, "QUALITY.html")}`);
assert.ok(!r.stdout.includes("problems:"));
assert.deepEqual(listing(parent).filter((f) => !f.startsWith("e2e")), parentBefore.filter((f) => !f.startsWith("e2e")), "nothing outside the folder");
assert.deepEqual(fs.readdirSync(home), [], "HOME untouched: no daemon state");

// Verifier line: after the headline and the last report's results, before the left-open line; the exit code does not change.
assert.equal(lines[2], `4 of 6 cases not approved by the verifier (1 not judged yet): see ${dir}/QUALITY.md`);
assert.ok(lines.indexOf(`3 left open: see ${dir}/QUALITY.md`) > 1);
const allApproved = copy((d) => {
  const v = fs.readFileSync(path.join(d, "VERIFY.md"), "utf8").split("\n").filter((l) => !/^\| TC-(1c|2a|3a)/.test(l)).join("\n");
  fs.writeFileSync(path.join(d, "VERIFY.md"), v + "| TC-3b | 1 | approved | same | " + readE2e(d).cases.find((c) => c.id === "TC-3b").verify.hash + " | 2026-11-14 | R4: ok. |\n");
  for (const id of ["TC-1c", "TC-2a", "TC-3a"]) fs.appendFileSync(path.join(d, "VERIFY.md"), `| ${id} | 1 | approved | same | ${readE2e(d).cases.find((c) => c.id === id).verify.hash} | 2026-11-14 | ok. |\n`);
});
r = run("report", allApproved);
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.ok(!r.stdout.includes("not approved") && !r.stdout.includes("not been judged"), r.stdout);
const onlyJudged = copy((d) => fs.appendFileSync(path.join(d, "VERIFY.md"), `| TC-3b | 1 | repair | same | ${readE2e(d).cases.find((c) => c.id === "TC-3b").verify.hash} | 2026-11-14 | R4: weak. |\n`));
r = run("report", onlyJudged);
assert.equal(r.stdout.split("\n")[2], `4 of 6 cases not approved by the verifier: see ${onlyJudged}/QUALITY.md`, "no bracket when none is unjudged");
const noVerdicts = copy((d) => fs.rmSync(path.join(d, "VERIFY.md")));
r = run("report", noVerdicts);
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.equal(r.stdout.split("\n")[2], "No case has been judged by the verifier yet.");
assert.ok(!r.stdout.includes("not approved"));

// Open items (no case, no Gap line) are not problems: exit 0, one line before the path.
assert.equal(q.open.length, 3);
assert.equal(lines.at(-2), `3 left open: see ${dir}/QUALITY.md`);
const acked = copy((d) => fs.appendFileSync(path.join(d, "TESTCASES.md"), "\n## Gaps\n- Gap: R3 · needs a wipe\n- Gap: R2.f1 · cannot be staged\n- Gap: R4 depth · one screen\n"));
r = run("report", acked);
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.ok(!r.stdout.includes("left open"), r.stdout);
assert.equal(r.stdout.split("\n")[0], "6 controls, 4 with a case, 1 with an approved case; 4 requirements, 3 with a case, 1 acknowledged, 2 with a case deep enough; 3 failures, 2 with a case, 1 acknowledged; 6 cases.");
// Set-aside capabilities: the headline names the scope exactly.
r = run("report", copy((d) => fs.appendFileSync(path.join(d, "PRD.md"), "\n- Non-goal: C6 · sharing needs a second phone\n")));
assert.equal(r.stdout.split("\n")[0], "5 controls in scope (1 set aside), 4 with a case, 1 with an approved case; 4 requirements, 3 with a case, 2 with a case deep enough; 3 failures, 2 with a case; 6 cases.");
const oneOpen = copy((d) => fs.appendFileSync(path.join(d, "TESTCASES.md"), "\n## Gaps\n- Gap: R3 · needs a wipe\n- Gap: R4 depth · one screen\n"));
r = run("report", oneOpen);
assert.equal(r.stdout.split("\n").at(-3), `1 left open: see ${oneOpen}/QUALITY.md`);
assert.ok(fs.readFileSync(path.join(oneOpen, "QUALITY.md"), "utf8").includes("## Left open"), "the named file has the list");
r = run("report", oneOpen + "/");
assert.ok(r.stdout.includes(`see ${oneOpen}/QUALITY.md`), "no double slash");
// A file named like a date directly inside reports/ is not a report folder.
assert.equal(run("report", copy((d) => fs.writeFileSync(path.join(d, "reports/2026-03-01"), "x"))).status, 0, "a dated file in reports/");

// Written in stages: a clean INVENTORY.md alone exits 0 and names what comes next; counts take the singular.
const early = copy((d) => {
  for (const f of ["PRD.md", "CUJs.md", "TESTCASES.md", "reports"]) fs.rmSync(path.join(d, f), { recursive: true });
  fs.writeFileSync(path.join(d, "INVENTORY.md"), '## S1 · ListFragment · "Notes"\n| Id | Control | Does | Source | States | Seen |\n| --- | --- | --- | --- | --- | --- |\n| C1 | text "New" | opens the editor | a.kt:1 | | yes |\n');
});
r = run("report", early);
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.deepEqual(r.stdout.split("\n").slice(0, 2), [
  "1 control, 0 with a case, 0 with an approved case; 0 requirements, 0 with a case, 0 with a case deep enough; 0 failures, 0 with a case; 0 cases.",
  "Not written yet: PRD.md, CUJs.md, TESTCASES.md. Next: PRD.md.",
]);
const one = copy((d) => {
  fs.rmSync(path.join(d, "reports"), { recursive: true });
  const t = fs.readFileSync(path.join(d, "TESTCASES.md"), "utf8");
  fs.writeFileSync(path.join(d, "TESTCASES.md"), t.slice(0, t.indexOf("### TC-1b")));
  subst(d, "PRD.md", "Proof: kept", "Proof: deep");
});
r = run("report", one);
assert.equal(r.status, 1);
assert.match(r.stdout, /; 1 case\.\n1 of 1 case not approved by the verifier: see [^\n]*\n1 problem:\n/);

// --check: current, then stale after an edit, and missing generated files named.
r = run("report", dir, "--check");
assert.equal(r.status, 0, r.stdout);
assert.equal(r.stdout.trim(), "All pages are current.");
const stamp = fs.statSync(path.join(dir, "QUALITY.md")).mtimeMs;
subst(dir, "PRD.md", "#", "# ");
r = run("report", dir, "--check");
assert.equal(r.status, 1);
assert.ok(r.stdout.includes("stale: PRD.html"), r.stdout);
assert.equal(fs.statSync(path.join(dir, "QUALITY.md")).mtimeMs, stamp, "--check writes nothing");
run("report", dir);
fs.rmSync(path.join(dir, "quality.json"));
r = run("report", dir, "--check");
assert.equal(r.status, 1);
assert.equal(r.stdout.trim(), "stale: quality.json");

// --check on a folder that never had pages: all of them, exit 1, nothing written.
const fresh = copy();
const freshBefore = listing(fresh);
r = run("report", "--check", fresh);
assert.equal(r.status, 1);
for (const f of ["PRD.html", "QUALITY.html", "QUALITY.md", "quality.json"]) assert.ok(r.stdout.includes(`stale: ${f}`), f);
assert.deepEqual(listing(fresh), freshBefore);

// Broken reference: exit 1, problem listed as file:line: message, files still written, path still last.
const broken = copy((d) => subst(d, "TESTCASES.md", "Covers: R4 (C2)", "Covers: R99"));
r = run("report", broken);
assert.equal(r.status, 1);
assert.match(r.stdout, /^\d+ problems?:$/m);
assert.match(r.stdout, /^TESTCASES\.md:\d+: .*R99/m);
assert.ok(fs.existsSync(path.join(broken, "QUALITY.html")));
assert.ok(r.stdout.trimEnd().split("\n").at(-1).startsWith("Open "));

// Default dir is ./e2e of the working directory.
const cwdRun = spawnSync(process.execPath, [bin, "e2e", "report", "--check"], { cwd: path.dirname(dir), encoding: "utf8", env: { ...process.env, HOME: home } });
assert.equal(cwdRun.status, 1);
assert.equal(cwdRun.stdout.trim(), "stale: quality.json", "reads ./e2e");

// Usage errors and a missing folder: exit 2.
r = run("report", path.join(root, "nope"));
assert.equal(r.status, 2);
assert.equal(r.stdout.trim(), `No such folder: ${path.join(root, "nope")}`);
for (const args of [[], ["nonsense"]]) {
  r = run(...args);
  assert.equal(r.status, 2);
  assert.ok((r.stdout + r.stderr).includes("Usage: codedroid-mcp e2e report [dir] [--check]"));
}

// Direct call.
const { runE2eReport } = await import("../src/e2e-report.js");
assert.equal(runE2eReport({ dir: copy() }).code, 0);

// Links never lead a write outside the folder; a refusal writes nothing at all.
const outside = path.join(root, "outside");
fs.mkdirSync(outside);
const target = path.join(outside, "target");
fs.writeFileSync(target, "precious");
const linkedFile = copy((d) => fs.symlinkSync(target, path.join(d, "QUALITY.md")));
r = run("report", linkedFile);
assert.equal(r.status, 2, r.stdout);
assert.equal(r.stdout.trim(), `Refusing to write QUALITY.md: it is a link or leads outside ${linkedFile}`);
assert.equal(fs.readFileSync(target, "utf8"), "precious");
assert.ok(!fs.existsSync(path.join(linkedFile, "PRD.html")), "nothing written after a refusal");
const outDir = path.join(outside, "reports-dir");
fs.mkdirSync(outDir);
const linkedDir = copy((d) => {
  fs.rmSync(path.join(d, "reports/2026-01-02"), { recursive: true });
  fs.cpSync(path.join(fixture, "reports/2026-01-02"), outDir, { recursive: true });
  fs.symlinkSync(outDir, path.join(d, "reports/2026-01-02"));
});
const outBefore = listing(outDir);
r = run("report", linkedDir);
// A report folder that is a link is not read at all (it is a problem, exit 1), so no page is written into it.
assert.equal(r.status, 1, r.stdout);
assert.ok(r.stdout.includes("reports/2026-01-02/REPORT.md:0: reports/2026-01-02/REPORT.md is a link or leads outside the folder: not read"), r.stdout);
assert.deepEqual(listing(outDir), outBefore, "nothing written through the link");
assert.ok(!fs.existsSync(path.join(outDir, "REPORT.html")));
const real = copy();
const viaLink = path.join(root, "link-to-e2e");
fs.symlinkSync(real, viaLink);
r = run("report", viaLink);
assert.equal(r.status, 0, r.stdout);
assert.ok(fs.existsSync(path.join(real, "QUALITY.html")), "a linked folder is fine");

// A write failure is exit 2, not 1 (1 means the documents have problems).
if (process.getuid?.() !== 0) {
  const ro = copy();
  fs.chmodSync(ro, 0o555);
  try {
    r = run("report", ro);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stdout.trim(), /^Cannot write \S+: .+/);
    assert.equal(r.stdout.trim().split("\n").length, 1);
  } finally {
    fs.chmodSync(ro, 0o755);
  }
}

// More than 20 problems: a summary per kind, the first 20, and a pointer to the page.
const many = copy((d) => {
  for (const f of fs.readdirSync(d)) if (f.endsWith(".md")) fs.rmSync(path.join(d, f));
  fs.rmSync(path.join(d, "reports"), { recursive: true });
  fs.writeFileSync(path.join(d, "PRD.md"), "# PRD\n");
  fs.writeFileSync(path.join(d, "TESTCASES.md"), Array.from({ length: 25 }, (_, i) => `### TC-${i + 1}a · P1 · Case ${i}\nFeature: F1 · Type: happy\nTier: core · Depth: screen\nRun mode: phone\n`).join("\n"));
});
const total = readE2e(many).problems.length;
assert.ok(total > 20);
r = run("report", many);
assert.equal(r.status, 1);
const out = r.stdout.split("\n");
assert.equal(out.find((l) => l.endsWith("problems:")), `${total} problems:`);
assert.ok(out.includes("  25 × <id> has no Covers: line"), r.stdout);
assert.equal(out.filter((l) => /^\S+:\d+: /.test(l)).length, 20);
assert.ok(out.includes(`and ${total - 20} more: see ${many}/QUALITY.md`), r.stdout);

// At exactly 20 problems all are listed; at 21 the summary per kind comes first and one is left for the page.
for (const k of [20, 21]) {
  const d = copy((x) => fs.appendFileSync(path.join(x, "TESTCASES.md"), Array.from({ length: k }, (_, i) => `\n### TC-1x${String.fromCharCode(97 + i)} · P1 · Extra\nFeature: F1 · Type: happy\nCovers: R1\nTier: core · Depth: screen\nExpected: x\nChanges: none\nPreconditions: x\nFail if: x\nInconclusive if: x\n`).join("")));
  assert.equal(readE2e(d).problems.length, k);
  const o = run("report", d).stdout.split("\n");
  assert.equal(o.find((l) => l.endsWith("problems:")), `${k} problems:`);
  assert.equal(o.filter((l) => /^\S+:\d+: /.test(l)).length, 20);
  assert.deepEqual(o.filter((l) => l.startsWith("  ")), k > 20 ? ["  21 × <id> has no Run mode: line (phone, task or manual)"] : [], `${k}`);
  assert.deepEqual(o.filter((l) => l.startsWith("and ")), k > 20 ? [`and 1 more: see ${d}/QUALITY.md`] : [], `${k}`);
}

// Unknown flags and extra arguments are usage errors and write nothing.
const flags = copy();
const flagsBefore = listing(flags);
for (const args of [["report", flags, "--chek"], ["report", flags, "--check=yes"], ["report", "-x"], ["report", "a", "b"]]) {
  r = run(...args);
  assert.equal(r.status, 2, args.join(" "));
  assert.ok(r.stderr.includes("Usage: codedroid-mcp e2e report [dir] [--check]"), args.join(" ") + r.stdout + r.stderr);
}
assert.deepEqual(listing(flags), flagsBefore);

// A folder with none of the four documents is refused in both modes, and nothing in it changes.
const empty = path.join(root, "not-e2e");
fs.mkdirSync(empty);
fs.writeFileSync(path.join(empty, "QUALITY.md"), "mine");
for (const mode of [[], ["--check"]]) {
  r = run("report", empty, ...mode);
  assert.equal(r.status, 2, r.stdout);
  assert.equal(r.stdout.trim(), `No e2e documents in ${empty}: expected INVENTORY.md, PRD.md, CUJs.md or TESTCASES.md`);
}
assert.deepEqual([fs.readdirSync(empty), fs.readFileSync(path.join(empty, "QUALITY.md"), "utf8")], [["QUALITY.md"], "mine"]);

// A folder in place of a document is a problem, not a crash.
r = run("report", copy((d) => { fs.rmSync(path.join(d, "PRD.md")); fs.mkdirSync(path.join(d, "PRD.md")); }));
assert.equal(r.status, 1, r.stdout + r.stderr);
assert.ok(r.stdout.includes("PRD.md:0: PRD.md is not a regular file: not read"), r.stdout + r.stderr);

// A REPORT.md that is a folder or a named pipe is a problem: no report page, and --check does not ask for one.
for (const make of [(p) => fs.mkdirSync(p), (p) => assert.equal(spawnSync("mkfifo", [p]).status, 0)]) {
  const odd = copy((d) => { fs.rmSync(path.join(d, "reports/2026-01-02/REPORT.md")); make(path.join(d, "reports/2026-01-02/REPORT.md")); });
  r = run("report", odd);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("reports/2026-01-02/REPORT.md:0: reports/2026-01-02/REPORT.md is not a regular file: not read"), r.stdout + r.stderr);
  assert.ok(!fs.existsSync(path.join(odd, "reports/2026-01-02/REPORT.html")));
  r = run("report", odd, "--check");
  assert.deepEqual([r.status, r.stdout.trim()], [0, "All pages are current."]);
}

// An existing target that is not a regular file is refused before anything is written, with no temp file left.
const notFile = [["reports/2026-01-02/REPORT.html", (p) => fs.mkdirSync(p)], ["QUALITY.md", (p) => assert.equal(spawnSync("mkfifo", [p]).status, 0)]];
for (const [rel, make] of notFile) {
  const d = copy();
  run("report", d);
  subst(d, "PRD.md", "#", "# ");
  fs.rmSync(path.join(d, rel));
  make(path.join(d, rel));
  const outs = ["QUALITY.md", "quality.json", "PRD.html", "CUJs.html", "TESTCASES.html", "QUALITY.html", "reports/2026-01-02/REPORT.html"].filter((f) => f !== rel);
  const was = outs.map((f) => fs.readFileSync(path.join(d, f), "utf8"));
  const names = listing(d);
  r = run("report", d);
  assert.deepEqual([r.status, r.stdout.trim()], [2, `Refusing to write ${rel}: it is not a regular file`], rel);
  assert.deepEqual(outs.map((f) => fs.readFileSync(path.join(d, f), "utf8")), was, `${rel}: nothing written`);
  assert.deepEqual(listing(d), names, `${rel}: no temp file`);
}

// A file of the user's named like a temp file is never touched, after a run that writes and after one that is refused.
const own = copy();
fs.writeFileSync(path.join(own, "QUALITY.md.tmp-1"), "mine");
r = run("report", own);
assert.equal(r.status, 0, r.stdout);
assert.equal(fs.readFileSync(path.join(own, "QUALITY.md.tmp-1"), "utf8"), "mine");
fs.rmSync(path.join(own, "PRD.html"));
fs.symlinkSync(path.join(own, "CUJs.html"), path.join(own, "PRD.html"));
r = run("report", own);
assert.equal(r.status, 2, r.stdout);
assert.equal(fs.readFileSync(path.join(own, "QUALITY.md.tmp-1"), "utf8"), "mine");

// --check never opens a page through a link or a page that is not a regular file: both are stale.
const linkPage = copy();
run("report", linkPage);
const pageCopy = path.join(root, "PRD-copy.html");
fs.renameSync(path.join(linkPage, "PRD.html"), pageCopy);
fs.symlinkSync(pageCopy, path.join(linkPage, "PRD.html"));
fs.rmSync(path.join(linkPage, "CUJs.html"));
assert.equal(spawnSync("mkfifo", [path.join(linkPage, "CUJs.html")]).status, 0);
r = run("report", linkPage, "--check");
assert.equal(r.status, 1, r.stdout + r.stderr);
assert.equal(r.stdout.trim(), "stale: PRD.html\nstale: CUJs.html");

// Every output goes to a temp name first and is renamed over its target: a hard link to an outside file is replaced, not written through.
const hard = copy();
run("report", hard);
const hardOutside = path.join(root, "hard-outside");
fs.writeFileSync(hardOutside, "precious");
fs.rmSync(path.join(hard, "QUALITY.md"));
fs.linkSync(hardOutside, path.join(hard, "QUALITY.md"));
r = run("report", hard);
assert.equal(r.status, 0, r.stdout + r.stderr);
assert.equal(fs.readFileSync(hardOutside, "utf8"), "precious");
assert.equal(fs.statSync(path.join(hard, "QUALITY.md")).nlink, 1);
assert.notEqual(fs.readFileSync(path.join(hard, "QUALITY.md"), "utf8"), "precious");
// A temp name that already exists, here a link to an outside file, is never opened: exit 2 and nothing changes.
const planted = copy();
fs.symlinkSync(hardOutside, path.join(planted, `QUALITY.md.tmp-${process.pid}`));
assert.deepEqual(runE2eReport({ dir: planted }), { code: 2, lines: ["Cannot write QUALITY.md: EEXIST"] });
assert.equal(fs.readFileSync(hardOutside, "utf8"), "precious");
assert.ok(!fs.existsSync(path.join(planted, "QUALITY.md")));

if (process.getuid?.() !== 0) {
  // One output that cannot be written: exit 2, no output changed, no temp file left.
  const part = copy();
  run("report", part);
  subst(part, "PRD.md", "#", "# ");
  const outs = ["QUALITY.md", "quality.json", "PRD.html", "CUJs.html", "TESTCASES.html", "QUALITY.html", "reports/2026-01-02/REPORT.html"];
  const bytes = () => outs.map((f) => fs.readFileSync(path.join(part, f), "utf8"));
  const partBefore = bytes();
  const rd = path.join(part, "reports/2026-01-02");
  fs.chmodSync(rd, 0o555);
  try {
    r = run("report", part);
  } finally {
    fs.chmodSync(rd, 0o755);
  }
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), "Cannot write reports/2026-01-02/REPORT.html: EACCES");
  assert.deepEqual(bytes(), partBefore, "no output changed");
  assert.deepEqual(listing(part).filter((f) => f.includes(".tmp-")), []);

  // A source that cannot be read is exit 2 with its name, in both modes; an unreadable screenshot is a problem.
  const locked = copy();
  fs.chmodSync(path.join(locked, "PRD.md"), 0);
  try {
    for (const mode of [[], ["--check"]]) {
      r = run("report", locked, ...mode);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.equal(r.stdout.trim(), "Cannot read PRD.md: EACCES");
    }
  } finally {
    fs.chmodSync(path.join(locked, "PRD.md"), 0o644);
  }
  fs.chmodSync(locked, 0);
  try {
    for (const mode of [[], ["--check"]]) {
      r = run("report", locked, ...mode);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.equal(r.stdout.trim(), "Cannot read INVENTORY.md: EACCES", "a folder that cannot be searched");
    }
  } finally {
    fs.chmodSync(locked, 0o755);
  }
  const dayLocked = copy();
  fs.chmodSync(path.join(dayLocked, "reports/2026-01-02"), 0);
  try {
    for (const mode of [[], ["--check"]]) {
      r = run("report", dayLocked, ...mode);
      assert.deepEqual([r.status, r.stdout.trim()], [2, "Cannot read reports/2026-01-02: EACCES"], `a dated report folder that cannot be read ${mode}`);
    }
  } finally {
    fs.chmodSync(path.join(dayLocked, "reports/2026-01-02"), 0o755);
  }
  const shotLocked = copy();
  const shot = path.join(shotLocked, "reports/2026-01-02/TC-1a.png");
  fs.chmodSync(shot, 0);
  try {
    r = run("report", shotLocked);
  } finally {
    fs.chmodSync(shot, 0o644);
  }
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("reports/2026-01-02/TC-1a.png:0: reports/2026-01-02/TC-1a.png cannot be read: EACCES"), r.stdout + r.stderr);
  const qj = JSON.parse(fs.readFileSync(path.join(shotLocked, "quality.json"), "utf8"));
  assert.deepEqual([qj.ok, qj.problems.length], [false, 1], "quality.json lists it too");
  const SHOT = "reports/2026-01-02/TC-1a.png cannot be read: EACCES";
  assert.ok(fs.readFileSync(path.join(shotLocked, "QUALITY.md"), "utf8").includes(`- reports/2026-01-02/TC-1a.png:0: ${SHOT}`), "QUALITY.md lists it");
  const qh = fs.readFileSync(path.join(shotLocked, "QUALITY.html"), "utf8");
  assert.ok(qh.includes(SHOT) && !qh.includes("No problems found"), "QUALITY.html lists it");
  for (const page of ["PRD.html", "reports/2026-01-02/REPORT.html"]) assert.ok(fs.readFileSync(path.join(shotLocked, page), "utf8").includes("See the 1 problem"), `${page} banner`);
}

assert.deepEqual(fs.readdirSync(home), [], "HOME still empty");
fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log("e2e command tests passed");
