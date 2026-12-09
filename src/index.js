#!/usr/bin/env node
/**
 * codedroid-mcp — connect any MCP client (Claude Code, Codex, Cursor, ...) to CodeDroid on the
 * Android phones paired with this computer.
 *
 * ONE daemon per computer owns the connections to the phones (through the CodeDroid server's relay)
 * and serves MCP over Streamable HTTP on localhost; clients either point at its URL or launch this
 * stdio shim, which auto-starts it.
 *
 * Modes:
 *   codedroid-mcp                  stdio shim → daemon (auto-starts it)  [default]
 *   codedroid-mcp daemon           run the daemon in the foreground
 *   codedroid-mcp setup [code]     add CodeDroid to this computer's coding clients, sign in, and
 *                                  set up the phone on adb if there is one (with a code: pair)
 *   codedroid-mcp login            sign in with Google: every phone on the account is reached
 *   codedroid-mcp logout           sign out
 *   codedroid-mcp pair <code>      pair with the phone showing <code> too, then connect to it
 *   codedroid-mcp connect [phone]  connect to the phones now (and get it allowed there), then exit
 *   codedroid-mcp unpair <phone>   forget one phone: a pairing, or one gone from the account
 *   codedroid-mcp status [phone]   what the running daemon sees
 *   codedroid-mcp stop             stop the running daemon
 *   codedroid-mcp call <tool> [json]  call one tool and print the result (scripts, CI)
 *   codedroid-mcp skill install|path  the agent skills, for clients without the plugin
 *   codedroid-mcp e2e report [dir] [--check]  quality report and HTML pages for an app's e2e folder
 *   codedroid-mcp e2e verdicts <file> [dir]   record the verifier's verdicts (JSON Lines) in e2e/VERIFY.md
 *   codedroid-mcp e2e verdicts --due [dir]    list the cases due for judging, with their text codes
 *   codedroid-mcp e2e usage start <step> [dir] | stop [dir]  record what one app-e2e step cost
 *   codedroid-mcp flow run <file>  replay a Maestro flow on the phone, with no model in the loop
 *   codedroid-mcp doctor           check Node, adb, pairing, the daemon, the phones and the clients
 *   codedroid-mcp viewer [phone]   a page showing the phone's screen, where you can take over
 *   codedroid-mcp screencast [phone]  a live view of the phone's screen, to watch and drive it
 *
 * Options: --port=<n> (or CODEDROID_MCP_PORT), default 4826. --server=<url> for pair. --no-adb (or
 * CODEDROID_MCP_ADB=0) leaves out the host-side adb tool. CODEDROID_SERIAL picks its device.
 *
 * All log output goes to stderr — stdout is reserved for MCP JSON-RPC frames.
 */
import { VERSION } from "./version.js";

function log(...parts) {
  process.stderr.write(`[codedroid-mcp] ${parts.join(" ")}\n`);
}

function fatal(message, code = 1) {
  process.stderr.write(`[codedroid-mcp] ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (const raw of argv) {
    if (!raw.startsWith("--")) {
      out._.push(raw);
      continue;
    }
    const eq = raw.indexOf("=");
    if (eq === -1) out[raw.slice(2)] = "true";
    else out[raw.slice(2, eq)] = raw.slice(eq + 1);
  }
  return out;
}

function resolvePort(args) {
  const raw = args.port ?? process.env.CODEDROID_MCP_PORT;
  if (raw === undefined) return undefined;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fatal(`Invalid port: ${raw}`);
  return port;
}

/**
 * The adb tool is ON unless turned off with --no-adb or CODEDROID_MCP_ADB=0, for this client's
 * session; for the `daemon` command, for every client. An unrecognised value leaves it off. */
function resolveEnableAdb(args) {
  if (args["no-adb"]) return false;
  if (args["adb"]) return true;
  const raw = process.env.CODEDROID_MCP_ADB;
  if (!raw) return true;
  return raw === "1" || raw.toLowerCase() === "true";
}

const HELP = `codedroid-mcp ${VERSION}

Gives an MCP client (Claude Code, Codex, Cursor...) your Android phones through CodeDroid: see the
screen, tap and type, hand CodeDroid a task, and run adb on this computer.

Usage:
  codedroid-mcp                     MCP stdio server (auto-starts the shared daemon)
  codedroid-mcp setup [code]        Add CodeDroid to the coding clients installed here, sign in
                                    with Google, and set up every phone on adb (install CodeDroid,
                                    turn it on, sign it in); with a code, pair with the phone
                                    showing it instead
                                    (--client=<ids> to choose, --yes to skip the questions,
                                    --no-login to skip signing in)
  codedroid-mcp login               Sign in with the Google account you use in CodeDroid: every
                                    phone signed in with it is reached, with nothing to pair
                                    (--ci prints a token for CODEDROID_TOKEN instead of saving,
                                    --no-browser, --server=<url>)
  codedroid-mcp logout              Sign out; pairings stay
  codedroid-mcp pair <code>         Pair with the phone showing <code>, then connect
                                    (--server=<url> when the phone's command has it).
                                    Pair each phone: earlier pairings stay.
  codedroid-mcp connect [phone]     Connect to the phones now; the first time, tap Allow on each
  codedroid-mcp unpair <phone>      Forget a phone that is gone (its id or model)
  codedroid-mcp status [phone]      What the running daemon sees
  codedroid-mcp stop                Stop the running daemon
  codedroid-mcp call <tool> [json]  Call one tool and print the result
  codedroid-mcp daemon              Run the shared daemon in the foreground
  codedroid-mcp skill install       Install the agent skills for Claude Code
                                    (--codex for Codex, --dir=<path> anywhere else)
  codedroid-mcp skill path          Print where the skill files are
  codedroid-mcp e2e report [dir]    Write QUALITY.md, quality.json and HTML pages for an app's e2e
                                    folder (default ./e2e); --check lists the stale pages instead
  codedroid-mcp e2e verdicts <file> [dir]
                                    Check the verifier's JSON Lines <file> and append its verdicts
                                    to VERIFY.md in the e2e folder (default ./e2e)
  codedroid-mcp e2e verdicts --due [dir]
                                    List the cases due for judging, per feature, each
                                    with the code of its current text; writes nothing
  codedroid-mcp e2e usage start <step> [dir]
  codedroid-mcp e2e usage stop [dir]
                                    Record what one app-e2e step cost (wall time, Claude tokens
                                    and estimated $, tool calls) in usage.jsonl in the e2e folder
                                    and the day's reports/<date>/usage.json
  codedroid-mcp flow run <file>     Replay a Maestro flow on the phone with no model in the loop
                                    (--device=<phone>, --env=KEY=VALUE, --screenshots=<dir>);
                                    exit 1 when a step fails. Run it from the project.
  codedroid-mcp doctor              Check Node, adb, this computer's pairing, the daemon, each
                                    phone's link and which coding clients have CodeDroid
  codedroid-mcp viewer [phone]      Open a page that shows the phone's screen while an agent drives
                                    it, where you can tap, type and press Back or Home
                                    (--interval=<seconds>, default 3)
  codedroid-mcp screencast [phone]  Stream the phone's screen live to a page on this computer,
                                    where you can also tap, drag, scroll and type: H.264 over adb,
                                    else through CodeDroid (--max-fps=<n>, --max-size=<px>, --open
                                    to open the browser)

Sign in first: run setup (or login) and sign in with the Google account you use in CodeDroid, and
every phone signed in with it is reached. Or set up one phone at a time: plug it in with USB
debugging on and run setup, which pairs it when it is on another account. A phone needs CodeDroid
signed in, online, with its accessibility service on. The adb tool, alone, needs the phone on this computer's adb. With several
phones, tools take a device argument naming one.

Options:
  --port=<n>   Daemon port (default 4826; env CODEDROID_MCP_PORT)
  --no-adb     Leave out the host-side adb tool for this client (env CODEDROID_MCP_ADB=0);
               with the daemon command, for every client. Overrides --adb.
  --version    Print version
  --help       This text

Env: CODEDROID_SERIAL picks the adb tool's device when several are attached, and the one setup sets
     up; ADB is the adb binary.
     CODEDROID_TOKEN is the account token from login --ci (CI); CODEDROID_SERVER its server.
     CODEDROID_MCP_UPDATE_CHECK=0 stops the daemon's daily look at npm for a newer release.

Clients:
  claude mcp add codedroid -- npx -y @codedroid/mcp
  codex mcp add codedroid -- npx -y @codedroid/mcp
  { "mcpServers": { "codedroid": { "command": "npx", "args": ["-y", "@codedroid/mcp"] } } }
  or by URL, with the daemon running: http://127.0.0.1:4826/mcp (streamable HTTP), sending
  Authorization: Bearer <the token in ~/.codedroid/daemon-token>, which stays the same across restarts
`;

/** Logger for daemon mode: stderr + ~/.codedroid/daemon.log (it is usually spawned with stdio ignored). */
async function makeDaemonLogger() {
  const { default: fs } = await import("fs");
  const { default: path } = await import("path");
  const { default: os } = await import("os");
  const logFile = path.join(os.homedir(), ".codedroid", "daemon.log");
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
  } catch (e) {
    /* stderr still works */
  }
  return (...parts) => {
    const line = `${new Date().toISOString()} ${parts.join(" ")}`;
    process.stderr.write(`[codedroid-mcp] ${line}\n`);
    try {
      fs.appendFileSync(logFile, line + "\n");
    } catch (e) {
      /* best-effort */
    }
  };
}

/** A client of the daemon, starting it if needed: for pair, connect, status and call. */
/** A client of the shared daemon, started if needed; [daemonLog] says so, on stderr unless told otherwise. */
async function daemonClient(port, enableAdbTool, daemonLog = log) {
  const { ensureDaemonRunning } = await import("./stdio-shim.js");
  const { DEFAULT_PORT } = await import("./daemon.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { daemonTransport } = await import("./daemon-transport.js");
  const { readDaemonToken } = await import("./host.js");
  const effective = port ?? DEFAULT_PORT;
  await ensureDaemonRunning(effective, daemonLog, { enableAdbTool });
  const client = new Client({ name: "codedroid-mcp-cli", version: VERSION });
  await client.connect(daemonTransport(effective, readDaemonToken(), { enableAdbTool }), { timeout: 150_000 });
  return client;
}

/** The running daemon's /health, or null when there is none. */
async function daemonHealth(port) {
  const { DEFAULT_PORT } = await import("./daemon.js");
  const { fetchHealth } = await import("./stdio-shim.js");
  return fetchHealth(port ?? DEFAULT_PORT);
}

/** The terminal a guided command (setup, login) talks to; nothing is asked with --yes or outside a terminal. */
async function guidedTerminal(args) {
  const { terminal } = await import("./terminal.js");
  return terminal({ interactive: !args.yes && !!process.stdin.isTTY && !!process.stdout.isTTY });
}

/** Stops with the next step when this computer has no phone to reach: not signed in and not paired. */
async function requirePhones() {
  const { PAIRING_STEPS, readAccount, readHosts } = await import("./host.js");
  if (!readHosts().length && !readAccount()) fatal(`This computer is not signed in or paired with a phone. ${PAIRING_STEPS}`);
}

/** `login --ci`: signs in without saving, and prints the token a CI keeps as its secret. */
async function runCiLogin({ server, browser = true } = {}) {
  const { login } = await import("./account.js");
  const { DEFAULT_SERVER } = await import("./host.js");
  const say = (line) => process.stdout.write(`${line}\n`);
  const account = await login({ server: server ?? DEFAULT_SERVER, log: say, open: browser, save: false });
  say(`Signed in as ${account.email ?? "your account"}. Nothing was saved here. Keep this token as the CODEDROID_TOKEN secret of your CI:\n\n${account.refresh_token}\n`);
  say("It stays valid while used at least every 30 days, and until this computer is removed in CodeDroid > Settings > Computers on a phone.");
}

/** What to tap on which phone, said before connecting: "the first time" is when the phone asks. */
async function allowPrompt(device) {
  const { findHost, readHosts } = await import("./host.js");
  let hosts = readHosts();
  try {
    if (device) hosts = [findHost(hosts, device)];
  } catch (e) {
    /* codedroid_status says what is wrong with the selector */
  }
  const name = phoneName(hosts.map((h) => h.device ?? {}));
  const names = hosts.map((h) => name(h.device ?? {}));
  const which = names.length > 1 ? `${names.length} phones: ${names.join(", ")}` : (names[0] ?? "your phone");
  return `Connecting to ${which}. If CodeDroid on the phone asks whether to allow this computer, tap Allow.`;
}

/** How the CLI names one of [phones] ({id, model}): its model, with its id when another phone shares it. */
function phoneName(phones) {
  const shared = (model) => phones.filter((p) => p.model === model).length > 1;
  return (p) => (!p.model ? "your phone" : shared(p.model) ? `${p.model} (${p.id})` : p.model);
}

function printResult(result) {
  for (const item of result.content ?? []) {
    if (item.type === "text") process.stdout.write(item.text + "\n");
    else if (item.type === "image") process.stdout.write(`[image ${item.mimeType}, ${item.data.length} base64 chars]\n`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) return void process.stdout.write(`codedroid-mcp ${VERSION}\n`);
  if (args.help || args._[0] === "help") return void process.stdout.write(HELP);

  const command = args._[0];
  const port = resolvePort(args);
  const enableAdbTool = resolveEnableAdb(args);

  if (command === "skill") {
    const { installSkills, SKILLS_SOURCE, defaultSkillsDir } = await import("./skill.js");
    if (args._[1] === "path") return void process.stdout.write(`${SKILLS_SOURCE}\n`);
    if (args._[1] !== "install") fatal("Usage: codedroid-mcp skill install [--codex | --dir=<path>] | codedroid-mcp skill path");
    const written = installSkills({ dir: args.dir ?? defaultSkillsDir({ codex: !!args.codex }) });
    process.stdout.write(`Installed:\n${written.map((p) => `  ${p}`).join("\n")}\nNew sessions pick them up.\n`);
    return;
  }

  if (command === "login") {
    if (args._.length > 1) fatal("Usage: codedroid-mcp login [--ci] [--no-browser] [--server=<url>]", 2);
    if (args.ci) return runCiLogin({ server: args.server, browser: !args["no-browser"] });
    const { login } = await import("./account.js");
    const { DEFAULT_SERVER } = await import("./host.js");
    const { finishLogin, loginOutput } = await import("./setup-cli.js");
    const t = await guidedTerminal(args);
    t.blank();
    t.heading(1, "Your account");
    let account;
    try {
      account = await login({ server: args.server ?? DEFAULT_SERVER, open: !args["no-browser"], ...loginOutput(t) });
    } catch (e) {
      t.fail(`Not signed in: ${e.message}`);
      process.exit(1);
    }
    t.ok(`Signed in as ${t.c.bold(account.email ?? "your account")}.`);
    // Connect now, so each phone asks to allow this computer while the person is here, not on
    // their agent's first call. A running daemon reads the account on its next request.
    await finishLogin(t, args, { daemonClient: () => daemonClient(port, enableAdbTool, () => {}), account });
    process.exit(process.exitCode ?? 0);
  }

  if (command === "logout") {
    const { logout } = await import("./account.js");
    const { readPairings } = await import("./host.js");
    const account = await logout();
    if (!account) return void process.stdout.write("This computer was not signed in.\n");
    if (account.fromEnv) return void process.stdout.write("Signed out on the server. Remove CODEDROID_TOKEN from the environment too.\n");
    const left = readPairings().length;
    process.stdout.write(`Signed out ${account.email ?? "the account"}.${left ? ` ${left} pairing${left === 1 ? "" : "s"} stay.` : ""}\n`);
    return;
  }

  if (command === "e2e") {
    const sub = args._[1];
    const usage = sub === "verdicts" ? "Usage: codedroid-mcp e2e verdicts <file> [dir] | codedroid-mcp e2e verdicts --due [dir]" : "Usage: codedroid-mcp e2e report [dir] [--check]";
    const flags = sub === "verdicts" ? ["--due"] : ["--check"];
    const unknown = process.argv.slice(2).some((a) => a.startsWith("-") && !flags.includes(a) && a !== "--help");
    const due = sub === "verdicts" && !!args.due;
    if (sub === "usage") {
      const act = args._[2];
      const mod = await import("./e2e-usage.js");
      const ok = act === "start" ? args._.length >= 4 && args._.length <= 5 : act === "stop" && args._.length <= 4;
      if (!ok || process.argv.slice(2).some((a) => a.startsWith("-"))) {
        process.stderr.write("Usage: codedroid-mcp e2e usage start <step> [dir] | codedroid-mcp e2e usage stop [dir]\n");
        process.exitCode = 2;
        return;
      }
      const { code, lines } = act === "start" ? mod.usageStart({ step: args._[3], dir: args._[4] ?? "e2e" }) : mod.usageStop({ dir: args._[3] ?? "e2e" });
      process.stdout.write(lines.join("\n") + "\n");
      process.exitCode = code;
      return;
    }
    if ((sub !== "report" && sub !== "verdicts") || unknown || (sub === "report" || due ? args._.length > 3 : args._.length < 3 || args._.length > 4)) {
      process.stderr.write(`${usage}\n`);
      process.exitCode = 2;
      return;
    }
    const { code, lines } = sub === "report"
      ? (await import("./e2e-report.js")).runE2eReport({ dir: args._[2] ?? "e2e", check: !!args.check })
      : due ? (await import("./e2e-verdicts.js")).listDue({ dir: args._[2] ?? "e2e" })
      : (await import("./e2e-verdicts.js")).recordVerdicts({ file: args._[2], dir: args._[3] ?? "e2e" });
    process.stdout.write(lines.join("\n") + "\n");
    process.exitCode = code;
    return;
  }

  if (command === "flow") {
    const usage = "Usage: codedroid-mcp flow run <file.yaml> [--device=<phone>] [--env=KEY=VALUE,...] [--screenshots=<dir>]";
    if (args._[1] !== "run" || !args._[2]) fatal(usage, 2);
    const { default: path } = await import("path");
    const file = path.resolve(args._[2]);
    const env = {};
    for (const pair of String(args.env ?? "").split(",").filter(Boolean)) {
      const eq = pair.indexOf("=");
      if (eq <= 0) fatal(`--env takes KEY=VALUE, not ${pair}`, 2);
      env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
    const toolArgs = {
      path: file,
      ...(Object.keys(env).length ? { env } : {}),
      ...(args.screenshots ? { screenshot_dir: path.resolve(args.screenshots) } : {}),
      ...(args.device ? { device: args.device } : {}),
    };
    await requirePhones();
    const client = await daemonClient(port, enableAdbTool);
    const phone = args.device ? { device: args.device } : {};
    // A free phone is claimed for the run, so the fleet sees what holds it, and let go after: a CI
    // run must not leave it held. One this computer already holds (an agent's) is left as it was.
    const claim = async () => {
      try {
        const info = await client.callTool({ name: "device_info", arguments: phone }, undefined, { timeout: 30_000 });
        if (info.isError || JSON.parse(info.content?.[0]?.text ?? "{}").status !== "available") return false;
        const claimed = await client.callTool(
          { name: "claim_device", arguments: { ...phone, purpose: `flow run ${path.basename(file)}`, idle_minutes: 5 } },
          undefined,
          { timeout: 30_000 },
        );
        return !claimed.isError;
      } catch (e) {
        return false;
      }
    };
    const claimed = await claim();
    let result;
    for (;;) {
      result = await client.callTool({ name: "run_flow", arguments: toolArgs }, undefined, { timeout: 600_000 });
      const text = result.content?.[0]?.text ?? "";
      if (result.isError || !text.startsWith("Still running")) break;
      log(text.split("\n")[0]);
    }
    if (claimed) await client.callTool({ name: "release_device", arguments: phone }, undefined, { timeout: 30_000 }).catch(() => {});
    printResult(result);
    await client.close();
    process.exit(result.isError ? 1 : 0);
  }

  if (command === "doctor") {
    const { collectDoctorReport, formatDoctorReport, realProbes } = await import("./doctor.js");
    const { readAccount, readHosts } = await import("./host.js");
    const report = await collectDoctorReport(
      realProbes({
        daemonHealth: async () => (await import("./stdio-shim.js")).checkDaemon(port ?? (await import("./daemon.js")).DEFAULT_PORT),
        phoneStatus: async () => {
          if (!readHosts().length && !readAccount()) return null;
          const client = await daemonClient(port, enableAdbTool);
          try {
            const result = await client.callTool({ name: "codedroid_status", arguments: {} }, undefined, { timeout: 150_000 });
            return JSON.parse(result.content?.[0]?.text ?? "null");
          } finally {
            await client.close();
          }
        },
      }),
    );
    process.stdout.write(formatDoctorReport(report).join("\n") + "\n");
    process.exit(report.ok ? 0 : 1);
  }

  if (command === "viewer") {
    await requirePhones();
    const { startViewer } = await import("./viewer.js");
    const seconds = Number(args.interval ?? 3);
    if (!(seconds >= 1 && seconds <= 60)) fatal("--interval takes 1 to 60 seconds.", 2);
    const device = args._.slice(1).join(" ") || undefined;
    const client = await daemonClient(port, enableAdbTool);
    const viewer = await startViewer({
      callTool: (name, toolArgs) => client.callTool({ name, arguments: toolArgs }, undefined, { timeout: 150_000 }),
      device,
      intervalMs: seconds * 1000,
    });
    process.stdout.write(`Open ${viewer.url}\nIt shows the phone every ${seconds} s while the tab is visible. Press Ctrl+C to stop.\n`);
    const stop = async () => {
      await viewer.close();
      await client.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  if (command === "screencast") {
    const device = args._.slice(1).join(" ") || undefined;
    const toolArgs = { action: "start", ...(device ? { device } : {}) };
    if (args["max-fps"]) toolArgs.max_fps = Number(args["max-fps"]);
    if (args["max-size"]) toolArgs.max_size = Number(args["max-size"]);
    const client = await daemonClient(port, true);
    const started = await client.callTool({ name: "screencast", arguments: toolArgs }, undefined, { timeout: 90_000 });
    const message = started.content?.[0]?.text ?? "";
    if (started.isError) {
      await client.close();
      fatal(message);
    }
    // Already running: another client's cast, shared, so this command leaves it to them.
    const reused = message.startsWith("Already streaming");
    process.stdout.write(`${message}\n${reused ? "It was already running, so it keeps running for its other viewers.\n" : "Press Ctrl+C to stop it.\n"}`);
    const url = /https?:\/\/\S+/.exec(message)?.[0];
    if (args.open && url) {
      const { spawn } = await import("child_process");
      const opener = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
      spawn(opener[0], opener.slice(1), { stdio: "ignore", detached: true }).on("error", () => {}).unref();
    }
    if (reused) {
      await client.close();
      return;
    }
    const stop = async () => {
      await client.callTool({ name: "screencast", arguments: { action: "stop", ...(device ? { device } : {}) } }, undefined, { timeout: 30_000 }).catch(() => {});
      await client.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  if (command === "setup") {
    const { runSetup } = await import("./setup-cli.js");
    const t = await guidedTerminal(args);
    const code = args._.slice(1).join(" ") || null;
    await runSetup(t, args, { daemonClient: () => daemonClient(port, enableAdbTool, () => {}), code });
    process.exit(process.exitCode ?? 0);
  }

  if (command === "daemon") {
    const { startDaemon, DEFAULT_PORT } = await import("./daemon.js");
    const daemonLog = await makeDaemonLogger();
    daemonLog(`v${VERSION} · daemon`);
    let daemon;
    try {
      daemon = await startDaemon({ port, log: daemonLog, enableAdbTool });
    } catch (e) {
      if (e.code === "EADDRINUSE") {
        const effectivePort = port ?? DEFAULT_PORT;
        const { assertAuthenticatedDaemon, checkDaemon } = await import("./stdio-shim.js");
        const existing = await checkDaemon(effectivePort);
        if (existing) {
          assertAuthenticatedDaemon(existing, effectivePort);
          daemonLog(`A CodeDroid daemon is already running on port ${effectivePort}.`);
          process.exit(0);
        }
        fatal(`Port ${effectivePort} is in use by something else. Pick another: codedroid-mcp daemon --port=<n> (clients must use the same).`);
      }
      throw e;
    }
    // This release, now running, brings the computer's other CodeDroid installs along with it, and
    // watches npm for the next one.
    const { refreshInstalls } = await import("./setup.js");
    const { startUpdateChecks } = await import("./update-check.js");
    try {
      for (const line of refreshInstalls()) daemonLog(line);
    } catch (e) {
      daemonLog(`Could not update the other installs on this computer: ${e.message}`);
    }
    startUpdateChecks({ log: daemonLog });
    const shutdown = async () => {
      await daemon.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  if (command === "stop") {
    const { notStopped, stillRunning, stopDaemon } = await import("./stdio-shim.js");
    const stopped = await stopDaemon(port);
    if (stillRunning(stopped.status)) fatal(notStopped(stopped));
    process.stdout.write(stopped.status === "stopped" ? "Stopped the daemon.\n" : "No daemon was running.\n");
    return;
  }

  if (command === "pair") {
    const code = args._.slice(1).join(" ");
    if (!code) fatal("Usage: codedroid-mcp pair <code> [--server=<url>]. setup pairs a phone over adb by itself; to reach your account's phones, run login.");
    const { DEFAULT_SERVER, deviceKey, pair } = await import("./host.js");
    const host = await pair(code, { server: args.server ?? DEFAULT_SERVER });
    log(`Paired with ${host.device.model ?? "the phone"} through ${host.server}.`);
    args._ = ["pair", deviceKey(host)];
    // A daemon that serves several phones reads new pairings itself. An older one connected, or
    // connecting, holds the old pairing's link; a disconnected one reads the new one.
    const health = await daemonHealth(port);
    if (health && !health.phones && health.phone !== "disconnected") {
      const { notStopped, stillRunning, stopDaemon } = await import("./stdio-shim.js");
      const stopped = await stopDaemon(port);
      if (stillRunning(stopped.status)) {
        fatal(`Paired, but the running daemon still holds the old pairing. ${notStopped(stopped)}`);
      }
      if (stopped.status === "stopped") log("Restarted the daemon for the new pairing.");
    }
  }

  if (command === "unpair") {
    const selector = args._.slice(1).join(" ");
    if (!selector) fatal("Usage: codedroid-mcp unpair <phone>, the phone's id or model as codedroid-mcp status shows it.");
    const { describeHost, deviceKey, findHost, readAccount, readHosts, unpair } = await import("./host.js");
    const { fetchDevices, removeDevice } = await import("./account.js");
    const account = readAccount();
    let removed;
    try {
      // `status` may show a phone newer than the saved list; without the server, that list serves.
      const accountDevices = account ? await fetchDevices(account).catch(() => undefined) : undefined;
      removed = findHost(readHosts({ accountDevices }), selector);
      if (removed.account) await removeDevice(account, removed.device.id);
      else unpair(deviceKey(removed));
    } catch (e) {
      fatal(e.message);
    }
    // A daemon that serves several phones lets go of it on its next request; an older one holds it until it stops.
    const health = await daemonHealth(port);
    if (health && !health.phones) {
      const { notStopped, stillRunning, stopDaemon } = await import("./stdio-shim.js");
      const stopped = await stopDaemon(port);
      if (stillRunning(stopped.status)) fatal(`Unpaired, but ${notStopped(stopped)}`);
    }
    process.stdout.write(
      removed.account
        ? `Removed ${describeHost(removed)} from your account's phones. It is listed again if CodeDroid on it comes back.\n`
        : `Unpaired ${describeHost(removed)}. To also remove this computer on the phone: CodeDroid > Settings > Computers.\n`,
    );
    return;
  }

  if (command === "status" || command === "connect" || command === "pair") {
    await requirePhones();
    const device = args._.slice(1).join(" ") || undefined;
    if (command !== "status") log(await allowPrompt(device));
    const client = await daemonClient(port, enableAdbTool);
    const result = await client.callTool({ name: "codedroid_status", arguments: { device } }, undefined, { timeout: 150_000 });
    await client.close();
    const status = JSON.parse(result.content?.[0]?.text ?? "{}");
    printResult(result);
    process.exit(status.connected ? (process.exitCode ?? 0) : 1);
  }

  if (command === "call") {
    const name = args._[1];
    if (!name) fatal("Usage: codedroid-mcp call <tool> ['{\"arg\": 1}']");
    let toolArgs = {};
    if (args._[2]) {
      try {
        toolArgs = JSON.parse(args._[2]);
      } catch (e) {
        fatal(`Arguments must be JSON: ${e.message}`);
      }
    }
    const client = await daemonClient(port, enableAdbTool);
    const result = await client.callTool({ name, arguments: toolArgs }, undefined, { timeout: 600_000 });
    printResult(result);
    await client.close();
    process.exit(result.isError ? 1 : 0);
  }

  if (command) fatal(`Unknown command: ${command}. See codedroid-mcp --help.`);

  const { runStdioShim } = await import("./stdio-shim.js");
  log(`v${VERSION} · stdio → shared daemon`);
  await runStdioShim({ port, log, enableAdbTool });
}

// Expected failures carry a message written for the user; CODEDROID_DEBUG=1 shows the stack.
main().catch((err) => fatal(process.env.CODEDROID_DEBUG ? err?.stack || String(err) : err?.message || String(err)));
