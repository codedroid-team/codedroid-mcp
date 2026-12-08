/**
 * The terminal the guided commands talk to: colors only where they belong, prompts that answer
 * without a terminal, a select that takes a number, and times as a person says them.
 *
 * Run: node test/terminal.test.mjs
 */
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { colorEnabled, fit, marks, pad, palette, stripAnsi, terminal, timeAgo, unicodeEnabled } from "../src/terminal.js";

/** A terminal writing to a buffer, answering from [answers] in turn. */
function fakeTerminal({ answers = [], tty = false, env = {}, interactive } = {}) {
  const out = new PassThrough();
  out.isTTY = tty;
  const chunks = [];
  out.on("data", (chunk) => chunks.push(String(chunk)));
  const input = new PassThrough();
  input.isTTY = tty;
  const t = terminal({ out, input, env, platform: "darwin", interactive });
  // Each question is answered on its next tick, as a person typing would.
  const feed = () => {
    const next = answers.shift();
    if (next !== undefined) setTimeout(() => (input.write(`${next}\n`), feed()), 5);
  };
  feed();
  return { t, text: () => chunks.join("") };
}

// ── colors: on for a terminal, off when piped, NO_COLOR and FORCE_COLOR decide ──
{
  assert.equal(colorEnabled({ isTTY: true }, {}), true);
  assert.equal(colorEnabled({ isTTY: false }, {}), false);
  assert.equal(colorEnabled({ isTTY: true }, { NO_COLOR: "1" }), false);
  assert.equal(colorEnabled({ isTTY: false }, { FORCE_COLOR: "1" }), true);
  assert.equal(colorEnabled({ isTTY: true }, { TERM: "dumb" }), false);
  assert.equal(palette(true).green("ok"), "\x1b[32mok\x1b[39m");
  assert.equal(palette(false).green("ok"), "ok");
  assert.equal(stripAnsi(palette(true).bold(palette(true).cyan("x"))), "x");
  assert.equal(pad(palette(true).bold("ab"), 4), `${palette(true).bold("ab")}  `, "padding counts no escape codes");
}

// ── marks: Unicode everywhere but Windows' classic console ──
{
  assert.equal(unicodeEnabled("darwin", {}), true);
  assert.equal(unicodeEnabled("win32", {}), false);
  assert.equal(unicodeEnabled("win32", { WT_SESSION: "1" }), true);
  assert.equal(marks(true).ok, "✔");
  assert.equal(marks(false).ok, "+");
}

// ── times: as a person says them ──
{
  const now = Date.parse("2026-12-08T12:00:00Z");
  assert.equal(timeAgo("2026-12-08T11:59:40Z", now), "just now");
  assert.equal(timeAgo("2026-12-08T11:45:00Z", now), "15 min ago");
  assert.equal(timeAgo("2026-12-08T09:00:00Z", now), "3 h ago");
  assert.equal(timeAgo("2026-12-06T12:00:00Z", now), "2 d ago");
  assert.equal(timeAgo("2026-11-01T12:00:00Z", now), "2026-11-01");
  assert.equal(timeAgo(null, now), null);
  assert.equal(timeAgo("soon", now), null);
}

// ── piped: no colors, the gutter and marks as plain text, and every prompt answered by its fallback ──
{
  const { t, text } = fakeTerminal();
  t.intro("CodeDroid setup");
  t.heading(1, "Clients");
  t.ok("done");
  t.fail("broke");
  t.warn("careful");
  t.note("aside");
  t.blank();
  t.outro("Done");
  assert.equal(await t.confirm("Go?"), true);
  assert.equal(await t.confirm("Go?", { yes: false }), false);
  assert.equal(await t.confirm("Go?", { fallback: false }), false);
  assert.equal(await t.select("Pick", [{ label: "a", value: 1 }, { label: "b", value: 2 }]), 1);
  assert.equal(await t.ask("Name?", "nobody"), "nobody");
  assert.equal(text(), "┌  CodeDroid setup\n◆  1  Clients\n│  ✔ done\n│  ✖ broke\n│  ▲ careful\n│  aside\n│\n└  Done\n");
}

// ── spin: no spinner when piped, the done line only, or the error's line ──
{
  const { t, text } = fakeTerminal();
  assert.equal(await t.spin("Working", async () => 42, { done: (n) => `Got ${n}` }), 42);
  await t.spin("Quiet", async () => null, { done: () => null });
  await t.spin("Waiting", async () => null, { done: () => null, long: true });
  await assert.rejects(t.spin("Failing", async () => { throw new Error("no"); }), /no/);
  assert.equal(text(), "│  ✔ Got 42\n│  · Waiting\n│  ✖ no\n");
}

// ── fit: cut to the width, escape codes not counted, colors reset after the cut ──
{
  const c = palette(true);
  assert.equal(fit("short", 10), "short");
  assert.equal(fit("abcdefghij", 5), "abcd…\x1b[0m");
  assert.equal(stripAnsi(fit(`${c.bold("abc")}defgh`, 6)), "abcde…");
  assert.equal(fit("abc", undefined), "abc", "no width, no cut");
}

// ── spin in a terminal: one line redrawn in place, never wider than the terminal ──
/** A terminal [columns] wide, its output collected. */
function ttyTerminal(columns = 30, { answers = [] } = {}) {
  const out = new PassThrough();
  out.isTTY = true;
  out.columns = columns;
  const chunks = [];
  out.on("data", (chunk) => chunks.push(String(chunk)));
  const input = new PassThrough();
  const t = terminal({ out, input, env: {}, platform: "darwin", interactive: answers.length > 0 });
  for (const answer of answers) setTimeout(() => input.write(`${answer}\n`), 200);
  return { t, text: () => chunks.join("") };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
{
  const { t, text } = ttyTerminal();
  await t.spin("Connecting to motorola moto g power - 2025 · tap Allow if it asks", () => wait(300), { done: () => null });
  const frames = text().split(/\r\x1b\[2K/).filter(Boolean);
  assert.ok(frames.length >= 2, "the spinner turned");
  for (const frame of frames) assert.ok(stripAnsi(frame).length <= 29, `a frame fits the width: ${JSON.stringify(frame)}`);
  assert.ok(!text().includes("\n"), "no new line while it spins");
}

// ── spin: the text changes in place, a line written meanwhile goes above it, a failure says why ──
{
  const { t, text } = ttyTerminal(80);
  await t.spin("Setting up", async (status) => {
    status("Installing");
    await wait(150);
    t.body("a line meanwhile");
    await wait(150);
  }, { done: () => "Set up" });
  const lines = stripAnsi(text()).split("\n");
  assert.match(lines[0], /│ {2}a line meanwhile$/, "the line is written over the spinner's");
  assert.match(text(), /Installing/);
  assert.match(lines.at(-2), /│ {2}✔ Set up$/);
  await assert.rejects(t.spin("Quiet failure", async () => { throw new Error("hidden"); }, { failed: () => null }));
  assert.ok(!text().includes("hidden"), "failed: null leaves no line");
}

// ── spin: a question while it turns stops it, and it turns again after the answer ──
{
  const { t, text } = ttyTerminal(80, { answers: ["y"] });
  const answer = await t.spin("Setting up", () => t.confirm("Install?"), { done: () => null });
  assert.equal(answer, true);
  const [before, after] = stripAnsi(text()).split("? Install? (Y/n)");
  assert.ok(before.endsWith("\x1b[0J│  ") && before.includes("Setting up\r\x1b[2K"), "the spinner's line is cleared for the question");
  assert.match(after, /\n│ {2}◒ Setting up\r\x1b\[2K$/, "it turns again after the answer, then clears");
}

// ── spin piped with long: the text and each change of it, one line each ──
{
  const { t, text } = fakeTerminal();
  await t.spin("Setting up", async (status) => status("Installing"), { done: () => null, long: true });
  assert.equal(text(), "│  · Setting up\n│  · Installing\n");
}

// ── interactive without raw mode: confirm reads y, n and Enter; select takes a number ──
{
  const { t, text } = fakeTerminal({ answers: ["n", "", "maybe", "y", "2", "9", ""], interactive: true });
  assert.equal(await t.confirm("Add?"), false);
  assert.equal(await t.confirm("Add?"), true, "Enter takes the default");
  assert.equal(await t.confirm("Add?"), true, "an answer that is neither is asked again");
  const options = [{ label: "all", value: "all" }, { label: "choose", value: "choose", hint: "one by one" }];
  assert.equal(await t.select("How?", options), "choose");
  assert.equal(await t.select("How?", options), "all", "a number out of range is asked again, Enter takes the first");
  assert.match(text(), /\? Add\? \(Y\/n\) /);
  assert.match(text(), /Type y or n\./);
  assert.match(text(), /1\. all\n│ {4}2\. choose one by one\n/);
  assert.match(text(), /Type a number from 1 to 2\./);
}

// ── a terminal with colors wraps the marks, not the text around them ──
{
  const { t, text } = fakeTerminal({ tty: true, env: { FORCE_COLOR: "1" } });
  t.ok("fine");
  assert.equal(text(), "\x1b[90m│\x1b[39m  \x1b[32m✔\x1b[39m fine\n");
}

console.log("terminal.test.mjs: ALL PASS");
