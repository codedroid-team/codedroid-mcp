/**
 * How the CLI's guided commands (setup, login) talk to a person at a terminal: colors, the marks
 * before a line, prompts, a spinner, and short relative times. The conventions of create-vite,
 * npm and the @clack prompts: a gutter bar down the left with a diamond at each step, green for
 * done, red for failed, yellow for a warning, cyan for a question or a command to run, grey for
 * ids, paths and hints, and a prompt that collapses to one line once answered.
 *
 * Colors are on only for a terminal: NO_COLOR turns them off, FORCE_COLOR on. Piped or scripted
 * output is the same text with no escape codes, so a test or a log reads it as written.
 */
import { createInterface, emitKeypressEvents } from "readline";

const ESC = "\x1b[";

/** Whether [stream] gets colors: FORCE_COLOR over NO_COLOR over whether it is a terminal. */
export function colorEnabled(stream = process.stdout, env = process.env) {
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0" && env.FORCE_COLOR !== "false") return true;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  return !!stream.isTTY && env.TERM !== "dumb";
}

/** Box-drawing and check marks need a UTF-8 console: every one but Windows' classic console. */
export function unicodeEnabled(platform = process.platform, env = process.env) {
  if (platform !== "win32") return true;
  return !!(env.WT_SESSION || env.TERM_PROGRAM || env.ConEmuANSI === "ON" || env.CI);
}

/** A palette: each function wraps text in a color, or returns it as is when colors are off. */
export function palette(enabled) {
  const wrap = (open, close) => (text) => (enabled ? `${ESC}${open}m${text}${ESC}${close}m` : String(text));
  return {
    enabled,
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    cyan: wrap(36, 39),
    gray: wrap(90, 39),
  };
}

/** The marks before a line, in Unicode or the ASCII that stands in for each. */
export function marks(unicode) {
  return unicode
    ? { ok: "✔", fail: "✖", warn: "▲", on: "●", off: "○", ask: "?", step: "◆", done: "◇", bar: "│", top: "┌", bottom: "└", pointer: "›", bullet: "·", spinner: ["◒", "◐", "◓", "◑"] }
    : { ok: "+", fail: "x", warn: "!", on: "*", off: "o", ask: "?", step: "#", done: "#", bar: "|", top: "+", bottom: "+", pointer: ">", bullet: "-", spinner: ["-", "\\", "|", "/"] };
}

/** The text of [line] without its escape codes, for measuring. */
export function stripAnsi(line) {
  return String(line).replace(/\x1b\[[0-9;]*m/g, "");
}

/** [text] padded with spaces to [width] columns, counting none of its escape codes. */
export function pad(text, width) {
  return `${text}${" ".repeat(Math.max(0, width - stripAnsi(text).length))}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago [when] (ISO 8601 or a date) was, as a person says it; null for no date. */
export function timeAgo(when, now = Date.now()) {
  const then = when instanceof Date ? when.getTime() : Date.parse(when ?? "");
  if (!Number.isFinite(then)) return null;
  const ago = Math.max(0, now - then);
  if (ago < MINUTE) return "just now";
  if (ago < HOUR) return `${Math.floor(ago / MINUTE)} min ago`;
  if (ago < DAY) return `${Math.floor(ago / HOUR)} h ago`;
  if (ago < 7 * DAY) return `${Math.floor(ago / DAY)} d ago`;
  return new Date(then).toISOString().slice(0, 10);
}

/**
 * A terminal to talk to, with [out] for text and [input] for answers. `interactive` is whether
 * it can ask at all: a script, or a run with --yes, answers nothing.
 */
export function terminal({ out = process.stdout, input = process.stdin, env = process.env, platform = process.platform, interactive } = {}) {
  const c = palette(colorEnabled(out, env));
  const m = marks(unicodeEnabled(platform, env));
  const tty = !!out.isTTY;
  const canAsk = interactive ?? (!!input.isTTY && tty);
  const write = (text) => out.write(text);
  const line = (text = "") => write(`${text}\n`);
  const gutter = `${c.gray(m.bar)}  `;

  const t = {
    c,
    m,
    tty,
    interactive: canAsk,
    write,
    line,
    /** An empty line of the gutter: the space between steps. */
    blank: () => line(c.gray(m.bar)),
    /** The first line: "┌  CodeDroid setup". */
    intro: (text) => line(`${c.gray(m.top)}  ${text}`),
    /** The last line of the gutter: "└  Setup complete". */
    outro: (text) => line(`${c.gray(m.bottom)}  ${text}`),
    /** A step's heading: "◆  1  Coding clients". */
    heading: (number, title) => line(`${c.cyan(m.step)}  ${c.cyan(c.bold(String(number)))}  ${c.bold(title)}`),
    /** A line within the step, in the gutter. */
    body: (text = "") => line(`${gutter}${text}`),
    ok: (text) => t.body(`${c.green(m.ok)} ${text}`),
    fail: (text) => t.body(`${c.red(m.fail)} ${text}`),
    warn: (text) => t.body(`${c.yellow(m.warn)} ${text}`),
    note: (text) => t.body(c.gray(text)),
    /** A filled dot for on, a hollow one for off. */
    dot: (on) => (on ? c.green(m.on) : c.gray(m.off)),

    /** The answer to [question] on a line of its own; [fallback] when nothing can be asked. */
    async ask(question, fallback = "") {
      if (!canAsk) return fallback;
      const rl = createInterface({ input, output: out });
      try {
        const answer = await new Promise((resolve) => rl.question(`${gutter}${c.cyan(m.ask)} ${c.bold(question)} `, resolve));
        return answer.trim();
      } finally {
        rl.close();
      }
    },

    /** Yes or no to [question]: Enter takes [yes], the default; [fallback] when nothing can be asked. */
    async confirm(question, { yes = true, fallback = yes } = {}) {
      if (!canAsk) return fallback;
      const hint = c.gray(yes ? "(Y/n)" : "(y/N)");
      for (;;) {
        const answer = (await t.ask(`${question} ${hint}`)).toLowerCase();
        if (answer === "") return yes;
        if (answer === "y" || answer === "yes") return true;
        if (answer === "n" || answer === "no") return false;
        t.note("Type y or n.");
      }
    },

    /**
     * One of [options] ({label, hint?, value}) for [question]: the arrow keys move, Enter or a
     * number picks, the first is the default. Once answered, the prompt collapses to one line.
     * [fallback] when nothing can be asked.
     */
    async select(question, options, { fallback = options[0]?.value } = {}) {
      if (!canAsk) return fallback;
      t.body(`${c.cyan(m.ask)} ${c.bold(question)}`);
      const picked = typeof input.setRawMode === "function" ? await selectByKeys(t, question, options, input) : await selectByNumber(t, options);
      return picked.value;
    },

    /**
     * Runs [work] with [text] shown and a spinner turning meanwhile; the line is replaced by
     * [done]'s (a function of the result, or a string; null for no line). A failure leaves a red
     * line with the error's message, and rethrows. Outside a terminal there is no spinner: [text]
     * is printed once when [long] says the wait is worth a line in a log.
     */
    async spin(text, work, { done = () => text, long = false } = {}) {
      let frame = 0;
      let timer;
      const show = () => `${gutter}${c.cyan(m.spinner[frame])} ${text}`;
      if (tty) {
        write(show());
        timer = setInterval(() => {
          frame = (frame + 1) % m.spinner.length;
          write(`\r${ESC}2K${show()}`);
        }, 120);
      } else if (long) {
        t.body(`${m.bullet} ${text}`);
      }
      const clear = () => {
        if (!timer) return;
        clearInterval(timer);
        write(`\r${ESC}2K`);
      };
      try {
        const result = await work();
        clear();
        const final = typeof done === "function" ? done(result) : done;
        if (final !== null && final !== undefined) t.ok(final);
        return result;
      } catch (e) {
        clear();
        t.fail(e.message);
        throw e;
      }
    },
  };
  return t;
}

/** One option as the list shows it: the current one green and pointed at, the rest dim. */
function optionLine(t, option, active) {
  const { c, m } = t;
  const hint = option.hint ? ` ${c.gray(option.hint)}` : "";
  return active ? `${c.green(m.on)} ${option.label}${hint}` : `${c.dim(m.off)} ${c.dim(option.label)}${hint}`;
}

/** A select for a terminal with no raw mode: the options numbered, and the number asked for. */
async function selectByNumber(t, options) {
  const { c } = t;
  options.forEach((option, i) => t.body(`  ${c.bold(String(i + 1))}. ${option.label}${option.hint ? ` ${c.gray(option.hint)}` : ""}`));
  for (;;) {
    const answer = await t.ask(c.gray(`Pick 1-${options.length} (1):`), "1");
    const index = answer === "" ? 0 : Number(answer) - 1;
    if (Number.isInteger(index) && options[index]) return options[index];
    t.note(`Type a number from 1 to ${options.length}.`);
  }
}

/** A select driven by keys: up and down (or j and k) move, Enter picks, a number picks at once. */
function selectByKeys(t, question, options, input) {
  const { c, m } = t;
  const gutter = `${c.gray(m.bar)}  `;
  const render = (current) => options.map((option, i) => `${gutter}  ${optionLine(t, option, i === current)}`).join("\n");
  const footer = `${gutter}  ${c.gray("↑/↓ to move, Enter to pick")}`;
  return new Promise((resolve) => {
    let current = 0;
    emitKeypressEvents(input);
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    t.write(`${render(current)}\n${footer}\n`);
    const lines = options.length + 1;
    const redraw = () => t.write(`${ESC}${lines}A${ESC}J${render(current)}\n${footer}\n`);
    const finish = (option) => {
      input.off("keypress", onKey);
      input.setRawMode(wasRaw ?? false);
      input.pause();
      // The question line above the options, the options and the footer become one answered line.
      t.write(`${ESC}${lines + 1}A${ESC}J`);
      t.body(`${c.green(m.done)} ${c.bold(question)} ${c.gray(m.pointer)} ${c.dim(option.label)}`);
      resolve(option);
    };
    const onKey = (str, key = {}) => {
      if (key.ctrl && key.name === "c") {
        input.setRawMode(wasRaw ?? false);
        t.write("\n");
        process.exit(130);
      }
      if (key.name === "up" || key.name === "k") current = (current - 1 + options.length) % options.length;
      else if (key.name === "down" || key.name === "j" || key.name === "tab") current = (current + 1) % options.length;
      else if (/^[1-9]$/.test(str ?? "") && options[Number(str) - 1]) return finish(options[Number(str) - 1]);
      else if (key.name === "return" || key.name === "enter") return finish(options[current]);
      else return;
      redraw();
    };
    input.on("keypress", onKey);
  });
}
