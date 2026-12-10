/**
 * adb — a single generic MCP tool that runs an adb command against a phone
 * attached to THIS computer (USB, or Wireless Debugging).
 *
 * On by default; --no-adb or CODEDROID_MCP_ADB=0 turns it off for a client, and it has a per-call
 * timeout. Marked destructive so clients ask before running it.
 *
 * It shells out to this machine's own `adb`, exactly like a developer typing `adb install app.apk`
 * themselves. With [PHONE_SHELL] on, and only for a phone that adb cannot reach, shell, exec-out,
 * logcat and uninstall go to the phone instead, to its `shell` tool (CodeDroid's Shell access).
 */
import { CallToolResultSchema, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { promisify } from "util";
import { summarizeInstrumentation } from "./instrumentation.js";
import { DEVICE_SCHEMA } from "./phones.js";
import { RoutingError } from "./proxy-core.js";

const execFileAsync = promisify(execFile);

export const MAX_OUTPUT_CHARS = 20_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const MAX_SAVED_BYTES = 100 * 1024 * 1024;
const DEFAULT_TIMEOUT_S = 60;
const TRANSFER_TIMEOUT_S = 300;
const MAX_TIMEOUT_S = 900;

// adb's global options that take a value: `-s SERIAL`, `-t ID`, `-H host`, `-P port`, `-L socket`,
// `--one-device SERIAL`, `--reply-fd FD`.
const VALUE_OPTIONS = new Set(["-s", "-t", "-H", "-P", "-L", "--one-device", "--reply-fd"]);
// Global options that pick the device, after which CODEDROID_SERIAL must not be added.
const DEVICE_OPTIONS = new Set(["-s", "-t", "-d", "-e"]);
// Subcommands whose rest is a command line for the phone's shell.
const SHELLS = new Set(["shell", "exec-out"]);
// Subcommands that move whole files, so they get the longer default timeout.
const TRANSFERS = new Set(["install", "install-multiple", "install-multi-package", "push", "pull", "sideload", "bugreport", "backup", "restore"]);
// Subcommands that act on this computer rather than the phone.
const HOST_ONLY = new Set(["keygen", "ppp", "server", "nodaemon", "fork-server", "start-server", "kill-server", "attach", "detach"]);
// Subcommands about adb itself, which need no phone.
const ABOUT_ADB = new Set([...HOST_ONLY, "devices", "version", "help", "connect", "disconnect", "pair", "mdns", "reconnect"]);
// The phone's shell tool caps a command at this; its binary output at 8 MiB.
const PHONE_MAX_TIMEOUT_S = 300;
const PHONE_MAX_SAVED_MB = 8;
const OLD_APP = /No tool named shell/;

/**
 * Whether the adb tool runs shell, exec-out, logcat and uninstall on a phone adb cannot reach,
 * through the phone's `shell` tool (CodeDroid's Shell access). Off until Shell access ships in the
 * app (CodeDroid-app's shellAccess), which lists no `shell` tool before then; flip both together.
 */
export const PHONE_SHELL = false;

/**
 * [command] as adb's argv. Up to the subcommand, and for host-side commands (install, push, pull),
 * words split on whitespace and quotes group them, so a path with spaces stays one argument. After
 * `shell` or `exec-out` (and its own -x style flags) the rest goes to the phone's shell as written,
 * quotes, pipes and all, which is what that shell expects.
 */
export function adbArgv(command) {
  const text = command.trim();
  const argv = [];
  let subcommand = null;
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) break;
    if (subcommand && SHELLS.has(subcommand) && !/^-[a-zA-Z]\s/.test(text.slice(i) + " ")) {
      argv.push(text.slice(i).trim());
      break;
    }
    let word = "";
    let quote = null;
    for (; i < text.length; i++) {
      const c = text[i];
      if (quote) {
        if (c === quote) quote = null;
        else word += c;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (/\s/.test(c)) {
        break;
      } else {
        word += c;
      }
    }
    if (!subcommand && !word.startsWith("-") && !VALUE_OPTIONS.has(argv[argv.length - 1])) subcommand = word;
    argv.push(word);
  }
  return argv;
}

/** [argv] split into its global options, subcommand and the subcommand's own arguments. */
function parseArgv(argv) {
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-")) i += VALUE_OPTIONS.has(argv[i]) ? 2 : 1;
  return { globals: argv.slice(0, i), subcommand: argv[i], rest: argv.slice(i + 1) };
}

/** Whether [globals] already pick the device; adb also takes `-sSERIAL` and `-tID`. */
function namesDevice(globals) {
  return globals.some((word) => DEVICE_OPTIONS.has(word) || /^-[st]./.test(word));
}

/** [file] with symlinks resolved, as far as it exists: a file to be pulled does not yet. */
function realPath(file) {
  try {
    return fs.realpathSync(file);
  } catch (e) {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(realPath(parent), path.basename(file));
  }
}

function isInside(dir, file) {
  const relative = path.relative(dir, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The client's project directory, or null without one. A client started in the home directory or
 * above it (GUI clients often are) has none: that would let push and pull reach every file.
 */
export function projectDir(cwd, home = os.homedir()) {
  if (!cwd || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) return null;
  const dir = realPath(cwd);
  return isInside(dir, realPath(home)) ? null : dir;
}

/** The files on this computer that [subcommand] copies to the phone or overwrites. */
function copiedHostFiles(subcommand, rest) {
  // A leading dash does not stop `-/../x` being a path: adb takes it as one after `--`, and bugreport
  // and restore always do. Without a separator it stays in the directory, so is safe to skip as a flag.
  const isFlag = (word) => word.startsWith("-") && !/[/\\]/.test(word);
  // After `--` every word is a path, even one that follows -z or looks like a flag.
  const separator = rest.indexOf("--");
  const options = separator < 0 ? rest : rest.slice(0, separator);
  const words = [
    ...options.filter((word, i) => !isFlag(word) && !["-z", "-f"].includes(options[i - 1])),
    ...(separator < 0 ? [] : rest.slice(separator + 1)),
  ];
  if (subcommand === "push") return words.slice(0, -1);
  if (subcommand === "pull") return [words.length > 1 ? words.at(-1) : "."];
  if (subcommand === "bugreport") return [words[0] ?? "."];
  if (subcommand === "restore") return words;
  // adb uses the last -f; one with no file is adb's own error.
  if (subcommand === "backup") return [rest.includes("-f") ? rest[rest.lastIndexOf("-f") + 1] ?? "." : "backup.adb"];
  return [];
}

/** Why [file] on this computer is out of reach, or null. [user] is what asked for it; [tool] the tool. */
function fileRefusal(file, user, project, tool = "adb") {
  const roots = [project, os.tmpdir(), "/tmp"].filter(Boolean).map(realPath);
  if (!path.isAbsolute(file) && !project) {
    return `${tool}: '${file}' is relative and this client has no project directory. Use an absolute path in ${roots.join(" or ")}.`;
  }
  if (!roots.some((root) => isInside(root, realPath(path.resolve(project ?? "/", file))))) {
    const advice = tool === "adb" ? "Copy it there, or ask the user to run this adb command." : "Use a path there.";
    return `${tool}: '${user}' can only use local files in ${roots.join(" or ")}, not '${file}'. ${advice}`;
  }
  return null;
}

/**
 * [file] as an absolute path a tool of this client may read or write: in the client's project
 * directory or the temp directory. Throws saying why not, naming [tool] and its [argument].
 */
export function confinedFile(file, cwd, tool, argument = "path") {
  const project = projectDir(cwd);
  const refusal = fileRefusal(String(file), argument, project, tool);
  if (refusal) throw new Error(refusal);
  return path.resolve(project ?? "/", String(file));
}

/**
 * Why [argv] must not run, or null. execFile keeps the command out of this computer's shell, but
 * adb itself can reach other servers and copy local files, and screen text can steer an agent.
 */
function refusal({ globals, subcommand, rest }, project) {
  if (globals.some((word) => /^-[HPL]/.test(word) || word === "-a")) {
    return "adb: -H, -P, -L and -a are not available here: this tool uses this computer's adb server as it is.";
  }
  if (HOST_ONLY.has(subcommand)) return `adb: '${subcommand}' is not available here: it acts on this computer, not the phone.`;
  if (subcommand === "sync") return "adb: 'sync' is not available here: it copies a local platform build onto the phone. Ask the user to run it.";
  if (subcommand?.startsWith("install") || subcommand === "sideload") {
    const relative = rest.find((word) => /\.(apk|apex|zip)$/i.test(word) && !path.isAbsolute(word));
    if (relative && !project) return `adb: '${relative}' is relative and this client has no project directory. Pass its absolute path.`;
  }
  for (const file of copiedHostFiles(subcommand, rest)) {
    const refused = fileRefusal(file, subcommand, project);
    if (refused) return refused;
  }
  return null;
}

/** Whether [listed], from `adb devices -l`, is the [paired] model: adb writes underscores and leaves out the maker. */
export function modelMatches(paired, listed) {
  const normalized = (model) => model.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const [full, short] = [normalized(paired), normalized(listed)];
  return full === short || full.endsWith(`_${short}`);
}

/**
 * The adb serial of the paired phone [selector] names: the one adb was seen to hold it on, else found
 * by its model, where two of one model stay for the caller to tell apart with -s.
 *
 * @returns {Promise<{serial: string} | {problem: string, absent?: boolean}>} absent: the phone is not on adb at all
 */
async function serialOf(selector, phones, runAdb, opts) {
  let pairing;
  try {
    pairing = phones.select(selector)[0].pairing;
  } catch (e) {
    return { problem: e.message };
  }
  const model = pairing.device?.model;
  const { stdout } = await runAdb(["devices", "-l"], opts);
  const attached = stdout.trim().split("\n").slice(1).filter((line) => line.trim());
  // Seen on adb by its id (local-transport.js): exact, even with two of one model, while adb still
  // lists it. The pairing keeps it for a while after the cable comes out.
  if (pairing.serial && attached.some((line) => line.split(/\s+/)[0] === pairing.serial)) return { serial: pairing.serial };
  const matches = attached.filter((line) => {
    const listed = /\bmodel:(\S+)/.exec(line)?.[1];
    return listed && model && modelMatches(model, listed);
  });
  if (matches.length === 1) return { serial: matches[0].split(/\s+/)[0] };
  const list = attached.join("\n") || "(none)";
  if (matches.length > 1) return { problem: `Several devices on this computer's adb are ${model}: pass -s <serial>.\n${list}` };
  return { problem: `${model ?? selector} is not on this computer's adb. On adb:\n${list}\n${hintFor(list) ?? CONNECT_PHONE}`, absent: true };
}

/** Where adb may be besides PATH: a GUI client's daemon does not get the terminal's PATH. */
export function adbLocations(env) {
  if (env.ADB) return [env.ADB];
  const home = os.homedir();
  const sdks = [
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    path.join(home, "Library", "Android", "sdk"),
    path.join(home, "Android", "Sdk"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Android", "Sdk"),
  ];
  return [
    "adb",
    ...sdks.filter(Boolean).map((sdk) => path.join(sdk, "platform-tools", "adb")),
    "/opt/homebrew/bin/adb",
    "/usr/local/bin/adb",
  ];
}

const ADB_MISSING =
  "adb was not found on this computer. Install Android platform-tools " +
  "(https://developer.android.com/tools/releases/platform-tools) or set ADB to its path.";

const CONNECT_PHONE =
  "On the phone turn on USB debugging and connect the cable, or use Wireless debugging (`pair <ip:port> <code>`, then `connect <ip:port>`). " +
  "CodeDroid's own tools, and install_apk to install a build, work without this.";

/** What to do about the failures adb's own message does not explain. */
const HINTS = [
  [/no devices\/emulators found|device '.*' not found/, `No phone is on this computer's adb. ${CONNECT_PHONE}`],
  [/unauthorized/, "Ask the user to accept the USB debugging prompt on the phone, then try again."],
  [/device offline|still connecting/, "Ask the user to reconnect the phone, then try again."],
  [/more than one (device|emulator)/, "Pass -s <serial> for the phone to use, or set CODEDROID_SERIAL."],
  [/INSTALL_FAILED_UPDATE_INCOMPATIBLE/, "The installed app has a different signature. Uninstalling it deletes its data: ask the user first."],
  [/INSTALL_FAILED_VERSION_DOWNGRADE/, "A newer version is installed. For a debuggable app add -d; otherwise ask the user about uninstalling it."],
  [/INSTALL_FAILED_TEST_ONLY/, "The APK is test-only: add -t."],
  [/INSTALL_FAILED_USER_RESTRICTED|INSTALL_FAILED_VERIFICATION_FAILURE/, "The phone blocked it. Ask the user to allow installing over USB in Developer options and to accept any prompt."],
  [/INSTALL_FAILED_NO_MATCHING_ABIS/, "The APK has no native code for this phone's CPU: rebuild for its ABI."],
  [/INSTALL_FAILED_INSUFFICIENT_STORAGE/, "The phone is out of storage. Ask the user to free some."],
  [/INSTRUMENTATION_FAILED|Unable to find instrumentation/, "That test runner is not on the phone. Install the test APK, and list runners with `shell pm list instrumentation`."],
];

function truncate(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const cut = text.length - MAX_OUTPUT_CHARS;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n…(truncated, ${cut} more chars)`;
}

/** [text] cut to size from its start, at a line: what a log ends with is what just happened. */
function truncateStart(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const tail = text.slice(-MAX_OUTPUT_CHARS);
  const kept = tail.slice(tail.indexOf("\n") + 1);
  return `…(truncated, ${text.length - kept.length} earlier chars)\n${kept}`;
}

function isLogcat({ subcommand, rest }) {
  return subcommand === "logcat" || (SHELLS.has(subcommand) && /^logcat\b/.test(rest.at(-1) ?? ""));
}

/** Only an unfiltered run: a pipe would leave lines out, and the summary would call that a crash. */
function isInstrumentation({ subcommand, rest }) {
  return SHELLS.has(subcommand) && /\bam\s+instrument\b[^|>]*$/.test(rest.at(-1) ?? "");
}

/** [word] as one word for the phone's shell. */
function shellQuote(word) {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/**
 * What [parsed] runs on the phone's own shell when adb cannot reach the phone: {command, tail} or,
 * for what only adb can do, {refusal}. Null for commands about adb itself (devices, version).
 */
export function phoneCommand(parsed) {
  const { subcommand, rest } = parsed;
  if (!subcommand || ABOUT_ADB.has(subcommand)) return null;
  if (SHELLS.has(subcommand)) {
    const line = rest.at(-1);
    if (!line || /^-[a-zA-Z]$/.test(line)) return { refusal: `An interactive '${subcommand}' needs adb: pass the command to run.` };
    return { command: line, tail: isLogcat(parsed) };
  }
  if (subcommand === "logcat") return { command: ["logcat", ...rest].map(shellQuote).join(" "), tail: true };
  if (subcommand === "uninstall") return { command: ["pm", "uninstall", ...rest].map(shellQuote).join(" "), tail: false };
  if (subcommand.startsWith("install")) return { refusal: "Install builds with install_apk: it works without adb." };
  return { refusal: `'${subcommand}' needs the phone on this computer's adb. Without it, shell, exec-out, logcat and uninstall run through CodeDroid's Shell access.` };
}

/**
 * What the handshake says about adb, appended to the phone's instructions. At most 400 bytes:
 * Claude Code keeps about 2 KB of a server's instructions and the phone's take up to 1,600.
 */
const INSTRUCTIONS =
  "You also have `adb`: this computer's adb, for the phone when it is on USB or Wireless debugging. Use " +
  "it to read logs (logcat -d), inspect state (dumpsys), start activities, and run instrumentation " +
  "tests; use install_apk to install builds and CodeDroid's tools to see and drive the screen. Never force-stop or " +
  "instrument com.codedroid.agent.";

/** [INSTRUCTIONS] with [PHONE_SHELL]: shell and logcat also reach a phone not on adb. */
const PHONE_SHELL_INSTRUCTIONS =
  "You also have `adb`: this computer's adb, or for a phone not on it, shell and logcat through " +
  "CodeDroid. Use it to read logs (logcat -d), inspect state (dumpsys), start activities, and run " +
  "instrumentation tests; use install_apk to install builds and CodeDroid's tools to see and drive the " +
  "screen. Never force-stop or instrument com.codedroid.agent.";

/** What the description adds with [PHONE_SHELL]. */
const PHONE_SHELL_DESCRIPTION = `A phone that is not on this computer's adb runs \`shell\`, \`exec-out\`, \`logcat\` and \`uninstall\` itself, as adb's shell user, through CodeDroid's Shell access (the user turns it on in CodeDroid > Settings > Computers; it needs Wi-Fi), for up to ${PHONE_MAX_TIMEOUT_S} s each and ${PHONE_MAX_SAVED_MB} MB with save_to. Install with install_apk; push, pull, forward and reverse need adb.`;

/** The tool's full guidance, read right before calling it; [phoneShell] adds the phone's own shell. */
const description = (phoneShell) => `
Run an adb command against the phone attached to this computer. Pass what you would type after \`adb\`, e.g. \`install -r -g app/build/outputs/apk/debug/app-debug.apk\`, \`logcat -d -t 300 *:E\`, \`shell dumpsys activity activities\`. Runs this machine's adb, so the phone must be on it (USB or Wireless debugging): CODEDROID_SERIAL or ANDROID_SERIAL, or -s in the command, or device, picks it when several devices are; otherwise adb's own default. Relative paths start from the client's working directory; use absolute ones if adb says it has none.

${phoneShell ? PHONE_SHELL_DESCRIPTION + "\n\n" : ""}USEFUL:
- Install and start: \`install -r -g <apk>\`, \`shell am start -W -n <pkg>/<activity>\`, \`shell am force-stop <pkg>\`, \`shell pm clear <pkg>\`.
- Logs: clear with \`logcat -c\` before acting, then \`logcat -d -t 300\`; crashes only: \`logcat -d -b crash\`; one app: \`shell pidof <pkg>\` then \`logcat -d --pid=<pid>\`.
- Tests: \`shell am instrument -w -r <test-pkg>/androidx.test.runner.AndroidJUnitRunner\` (add \`-e class <Class>\`; set timeout_s). The reply sums up the run: counts, and each failure's stack.
- Dev server on this computer, reachable from the phone over USB: \`reverse tcp:8081 tcp:8081\`.
- Binary output: \`exec-out screencap -p\` with save_to.
- State: \`shell dumpsys window | grep mCurrentFocus\`, \`shell dumpsys package <pkg>\`, \`shell settings get global <key>\`.

RULES:
- On a phone with several users, \`settings\`, \`content\`, \`pm grant\` and \`appops\` need \`--user $(adb shell am get-current-user)\`; adb defaults to user 0.
- Do not force-stop, clear or instrument com.codedroid.agent: it switches CodeDroid's accessibility off and its tools stop working.
- \`uiautomator dump\` and UiAutomator-based tests suspend CodeDroid's accessibility while they run; use get_screen to read the screen.
- Never stream: \`logcat\` without \`-d\`, \`screenrecord\` without \`--time-limit\` run until timeout_s.
- Ask the user before uninstalling, clearing data, rebooting or deleting files.
- \`push\`, \`pull\`, \`bugreport\`, \`backup\`, \`restore\` and save_to only use local files in the project or the temp directory; \`install\` takes any path.
- Quotes group words for adb itself (\`install "my app.apk"\`); everything after \`shell\` goes to the phone's shell as written, which does quote, pipe and chain.
- Output is cut at 20,000 characters, keeping the start (for logcat, the end): filter on the phone with grep or head, or pass save_to to keep all of it.
`.trim();

/**
 * Build the tool.
 *
 * The `run`/`env` seams exist so tests can drive the handler without a real
 * adb on PATH: `promisify(execFile)` is captured at module load, so an ESM
 * test can never monkeypatch it after the fact. Mirrors the injection style
 * of `PhoneManager({ transportFactory })` elsewhere in this package.
 *
 * @param {{
 *   run?: (file: string, args: string[], opts: object) => Promise<{stdout: string, stderr: string}>,
 *   env?: Record<string, string | undefined>,
 *   cwd?: string | null,
 *   phones?: import("./phones.js").Phones,
 *   track?: (name: string, device: string | undefined, meta: object | undefined, result: object) => void,
 *   phoneShell?: boolean,
 * }} [deps] cwd is the client's working directory: the daemon's own is whichever client started it.
 *   track is told of each command sent to a phone, which holds it for the session (session-tools.js).
 *   phoneShell sends commands for a phone adb cannot reach to its `shell` tool ([PHONE_SHELL]).
 */
export function createAdbTool({ run = execFileAsync, env = process.env, cwd = null, phones, track, phoneShell = PHONE_SHELL } = {}) {
  /** With stdin closed: a bare `shell` would otherwise wait on it until the timeout. */
  const runChild = (file, args, opts) => {
    const running = run(file, args, opts);
    running.child?.stdin?.end();
    return running;
  };
  /** Runs adb from the first location that has it. */
  const runAdb = async (args, opts) => {
    const locations = adbLocations(env);
    for (const [i, file] of locations.entries()) {
      try {
        return await runChild(file, args, opts);
      } catch (e) {
        if (e?.code !== "ENOENT" || i === locations.length - 1) throw e;
      }
    }
  };

  return {
    /** Merged into the handshake instructions by buildProxyServer. */
    instructions: phoneShell ? PHONE_SHELL_INSTRUCTIONS : INSTRUCTIONS,
    definition: {
      name: "adb",
      title: "Run adb",
      description: description(phoneShell),
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Arguments to pass to adb, e.g. 'shell pm list packages -3'",
          },
          timeout_s: {
            type: "number",
            description: `Seconds before it is stopped (default ${DEFAULT_TIMEOUT_S}, ${TRANSFER_TIMEOUT_S} for installs and file transfers, max ${MAX_TIMEOUT_S})`,
          },
          save_to: {
            type: "string",
            description: "File on this computer for the command's raw stdout, in the project or temp directory, instead of returning it: for binary or very long output",
          },
          device: DEVICE_SCHEMA,
        },
        required: ["command"],
      },
      annotations: { title: "Run adb", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },

    /**
     * @param {{command?: string, timeout_s?: number, save_to?: string, device?: string}} args
     * @param {{meta?: object}} [context] the calling session's, so the phone counts a shell command as its
     */
    async handler(args, { meta } = {}) {
      const command = args?.command;
      if (typeof command !== "string" || !command.trim()) {
        return {
          content: [{ type: "text", text: "adb: 'command' must be a non-empty string" }],
          isError: true,
        };
      }

      // execFile — NOT exec()/shell:true — so metacharacters in `command`
      // (`;`, `&&`, backticks, `|`) reach adb as literal argv entries instead of
      // being interpreted by a shell ON THIS MACHINE. This is a generic *adb*
      // passthrough, deliberately not a generic host-shell passthrough.
      //
      // It does NOT follow that the phone sees them literally: `adb shell X; Y`
      // hands "X; Y" to the *device's* shell, which does chain (verified on
      // device 2026-08-06 — `shell echo hi; touch /sdcard/PWNED` created the
      // file). That is inherent to `adb shell` and expected for a dev tool; the
      // boundary this protects is the host, not the phone.
      const argv = adbArgv(command);
      const parsed = parseArgv(argv);
      const home = os.homedir();
      const project = projectDir(cwd, home);
      const saveTo = args?.save_to;
      if (saveTo !== undefined && (typeof saveTo !== "string" || !saveTo.trim())) return failure("adb: 'save_to' must be a file path");
      const refused = refusal(parsed, project) ?? (saveTo ? fileRefusal(saveTo, "save_to", project) : null);
      if (refused) return failure(refused);

      const clip = isLogcat(parsed) ? truncateStart : truncate;
      const defaultTimeoutS = TRANSFERS.has(parsed.subcommand) ? TRANSFER_TIMEOUT_S : DEFAULT_TIMEOUT_S;
      const timeoutS = Math.min(Math.max(Number(args?.timeout_s) || defaultTimeoutS, 1), MAX_TIMEOUT_S);
      const opts = { timeout: timeoutS * 1000, maxBuffer: MAX_OUTPUT_BYTES, cwd: project ?? home };
      const summary = (text) => (isInstrumentation(parsed) ? summarizeInstrumentation(text) : null);

      /**
       * The command run on phone [device] through CodeDroid's Shell access, answered as adb would
       * have, for a phone adb cannot reach ([why] says how). Null for a command that is not the phone's.
       */
      const onPhone = async (device, why) => {
        const routed = phones && phoneShell ? phoneCommand(parsed) : null;
        if (!routed) return null;
        if (routed.refusal) return failure(why, routed.refusal);
        const phoneTimeoutS = Math.min(timeoutS, PHONE_MAX_TIMEOUT_S);
        let result;
        try {
          result = await phones.request(
            {
              method: "tools/call",
              params: {
                name: "shell",
                arguments: { command: routed.command, timeout_s: phoneTimeoutS, tail: routed.tail, binary: !!saveTo, ...(device ? { device } : {}) },
                ...(meta ? { _meta: meta } : {}),
              },
            },
            CallToolResultSchema,
            { timeout: (phoneTimeoutS + 30) * 1000 },
          );
        } catch (e) {
          // Sent, but no answer: the phone runs one command at a time, so this one may still run.
          const unanswered = !(e instanceof RoutingError) && [ErrorCode.RequestTimeout, ErrorCode.ConnectionClosed].includes(e?.code);
          if (!unanswered) return failure(why, `CodeDroid could not run it on the phone either: ${e?.message ?? e}`);
          return failure(
            `adb: CodeDroid lost the phone's answer (${e?.message ?? e}). The command may or may not have run there: ` +
              "check its effect before running it again.",
          );
        }
        track?.("shell", device, meta, result);
        return fromPhone(result, { why, saveFile: saveTo && path.resolve(project ?? "/", saveTo), timeoutS: phoneTimeoutS, clip, summary });
      };

      // A command for no device in particular goes to the one paired phone when adb finds none.
      const pinned = namesDevice(parsed.globals) || !!(env.CODEDROID_SERIAL || env.ANDROID_SERIAL);
      try {
        let serial = env.CODEDROID_SERIAL || env.ANDROID_SERIAL;
        if (namesDevice(parsed.globals)) {
          serial = null;
        } else if (args?.device) {
          let found;
          try {
            found = await serialOf(args.device, phones, runAdb, opts);
          } catch (e) {
            if (e?.code !== "ENOENT") throw e;
            found = { problem: ADB_MISSING, absent: true };
          }
          if (found.absent) return (await onPhone(args.device, truncate(found.problem))) ?? failure(truncate(found.problem));
          if (found.problem) return failure(truncate(found.problem));
          serial = found.serial;
        } else if (phoneShell && parsed.subcommand === "logcat" && !pinned && phones?.select().length > 0) {
          // adb's logcat waits for a device rather than failing without one, so look first.
          const { stdout } = await runAdb(["devices"], opts);
          if (!stdout.trim().split("\n").slice(1).some((line) => line.trim())) {
            const routed = await onPhone(undefined, `No phone is on this computer's adb. ${CONNECT_PHONE}`);
            if (routed) return routed;
          }
        }
        const fullArgv = serial ? ["-s", serial, ...argv] : argv;
        if (saveTo) {
          const { stdout, stderr } = await runAdb(fullArgv, { ...opts, encoding: "buffer", maxBuffer: MAX_SAVED_BYTES });
          return await saved(path.resolve(project ?? "/", saveTo), stdout, stderr);
        }
        const { stdout, stderr } = await runAdb(fullArgv, opts);
        // Binary decoded as text is damaged and useless; real text never holds a NUL.
        if (stdout.slice(0, 4096).includes("\0")) {
          return failure("adb: this command's output is binary. Pass save_to with a file in the project or temp directory to get it.");
        }
        const text = joinOutput(stdout, stderr) || "(no output)";
        const tests = summary(text);
        if (tests) return tests.ok ? { content: [{ type: "text", text: truncate(tests.text) }] } : failure(truncate(tests.text), hintFor(text));
        // Older platform-tools exit 0 from a failed install.
        const failed = parsed.subcommand?.startsWith("install") && /^Failure \[|failed to install/m.test(text);
        return failed ? failure(clip(text), hintFor(text)) : { content: [{ type: "text", text: clip(text) }] };
      } catch (e) {
        // Never let a failed adb invocation escape past the MCP boundary — the
        // model can act on "device unauthorized" text, but not on a dead session.
        const unpinned = phoneShell && !pinned && !args?.device && phones?.select().length > 0;
        if (e?.code === "ENOENT") return (unpinned && (await onPhone(undefined, ADB_MISSING))) || failure(ADB_MISSING);
        // Only the start of the output is kept anyway, so too much of it is not a failure.
        if (e?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          if (saveTo) return failure(`adb: the output passed ${MAX_SAVED_BYTES / (1024 * 1024)} MB, so nothing was saved. Narrow the command.`);
          const output = joinOutput(e.stdout, e.stderr);
          const tests = summary(output);
          if (tests) return failure(truncate(tests.text), `The output passed ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB, so the end of the run is missing.`);
          const newestLost = isLogcat(parsed) ? `\nThe output passed ${MAX_OUTPUT_BYTES / (1024 * 1024)} MB, so the newest lines are missing: narrow it with -t or a filter, or pass save_to.` : "";
          return { content: [{ type: "text", text: clip(output) + newestLost }] };
        }
        // A file's bytes are not for reading here, only what adb said about them.
        const output = joinOutput(saveTo ? "" : e?.stdout, e?.stderr);
        const shown = summary(output)?.text ?? output;
        if (e?.killed) {
          return failure(clip(shown), `adb was stopped after ${timeoutS}s. Raise timeout_s, or avoid commands that stream or wait.`);
        }
        const text = [shown, e?.message?.split("\n")[0]].filter(Boolean).join("\n") || String(e);
        if (unpinned && /no devices\/emulators found/.test(text)) {
          const routed = await onPhone(undefined, [clip(text), hintFor(text)].join("\n"));
          if (routed) return routed;
        }
        const devices = /more than one (device|emulator)/.test(text) ? await listDevices(runAdb, opts) : "";
        return failure(clip(text), hintFor(text), devices);
      }
    },
  };
}

/** adb's output, without the notice it prints when it has to start its server. */
function joinOutput(stdout, stderr) {
  const notices = /^\* daemon .*\n?/gm;
  return [stdout, stderr?.toString().replace(notices, "")].filter(Boolean).join("\n").trim();
}

/** [stdout] written to [file], or why it was not. An empty file would pass for a result. */
async function saved(file, stdout, stderr) {
  const said = joinOutput("", stderr);
  if (!stdout?.length) return failure(["adb: the command wrote nothing, so nothing was saved.", said].filter(Boolean).join("\n"));
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, stdout);
  } catch (e) {
    return failure(`adb: could not save to ${file}: ${e.message}`);
  }
  return { content: [{ type: "text", text: [`Saved ${stdout.length} bytes to ${file}`, said].filter(Boolean).join("\n") }] };
}

/**
 * The phone's shell tool's [result] as adb would have answered it. [why] says why adb could not,
 * which matters only when the phone cannot run it either; [saveFile] takes stdout for save_to.
 */
async function fromPhone(result, { why, saveFile, timeoutS, clip, summary }) {
  const body = result.content?.[0]?.text ?? "";
  if (result.isError) {
    if (OLD_APP.test(body)) return failure(why, "CodeDroid on the phone is too old to run shell commands without adb: ask the user to update it.");
    let refusal;
    try {
      refusal = JSON.parse(body);
    } catch (e) {
      refusal = { message: body };
    }
    // Set up or reach Shell access, or adb: either fixes it. Anything else is about the command.
    const unavailable = ["needs_setup", "failed"].includes(refusal.error);
    return failure(unavailable ? why : null, `CodeDroid's Shell access could not run it: ${refusal.message}`, refusal.hint);
  }
  let out;
  try {
    out = JSON.parse(body);
  } catch (e) {
    return failure(`adb: CodeDroid's Shell access answered: ${body}`);
  }
  const stopped = out.timed_out ? `It was stopped after ${timeoutS}s on the phone. Raise timeout_s (at most ${PHONE_MAX_TIMEOUT_S} without adb), or avoid commands that stream or wait.` : null;
  const exited = out.exit_code ? `Exit code ${out.exit_code}.` : null;
  if (saveFile) {
    if (out.stdout_dropped_bytes) return failure(`adb: the output passed ${PHONE_MAX_SAVED_MB} MB, the most the phone sends without adb, so nothing was saved. Narrow the command.`);
    if (stopped || exited) return failure(joinOutput("", out.stderr), stopped ?? exited);
    return saved(saveFile, Buffer.from(out.stdout_base64 ?? "", "base64"), out.stderr);
  }
  if (out.note) return failure("adb: this command's output is binary. Pass save_to with a file in the project or temp directory to get it.");
  const said = joinOutput(out.stdout, out.stderr);
  const text = said || "(no output)";
  const left = out.stdout_dropped_bytes ? `(The phone left out ${out.stdout_dropped_bytes} bytes of output past its limit.)` : null;
  const tests = summary(text);
  if (stopped) return failure(clip(summary(said)?.text ?? said), stopped);
  if (tests) return tests.ok ? { content: [{ type: "text", text: truncate(tests.text) }] } : failure(truncate(tests.text), hintFor(text));
  if (exited) return failure(clip(text), exited, hintFor(text));
  return { content: [{ type: "text", text: [clip(text), left].filter(Boolean).join("\n") }] };
}

function hintFor(text) {
  return HINTS.find(([pattern]) => pattern.test(text))?.[1];
}

/** [output], already cut to size, followed by [notes], which long output must not push out. */
function failure(output, ...notes) {
  return { content: [{ type: "text", text: [output, ...notes].filter(Boolean).join("\n") }], isError: true };
}

async function listDevices(runAdb, opts) {
  try {
    return (await runAdb(["devices", "-l"], opts)).stdout.trim();
  } catch (e) {
    return "";
  }
}
