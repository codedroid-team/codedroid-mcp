/**
 * The CLI against real daemons it starts itself — no phone required.
 *
 * A client's adb setting (flag or env) must decide its own session, and `stop` must say so when
 * a daemon refuses it rather than claim it stopped. Each CLI run has its own home, so this never
 * touches the real ~/.codedroid or a running daemon.
 *
 * Run: node test/cli.test.mjs
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../src/daemon.js";
import { daemonProof } from "../src/daemon-proof.js";
import { daemonTokenPath, ensureDaemonToken } from "../src/host.js";
import { VERSION } from "../src/version.js";

const indexPath = fileURLToPath(new URL("../src/index.js", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "codedroid-cli-"));

/** The last of setup's next steps, numbered from [n]: the prompts to try, and where to go from them. */
const askStep = (n) =>
  `   ${n}. Try it. Ask your coding agent:\n` +
  `        "What is on my device's screen right now?"\n` +
  `        "Open Settings on my device and turn on dark mode."\n` +
  `        "Install my app's debug build on the device, go through sign-up, and fix whatever breaks."\n` +
  `   ${n + 1}. Go further:\n` +
  `        /app-e2e                          test an app end to end on the device, with a report of what passed\n` +
  `        npx -y @codedroid/mcp screencast  watch the device's screen live while the agent works\n` +
  `        npx -y @codedroid/mcp doctor      check Node, adb, the sign-in, the daemon and every client\n` +
  `\n   Docs: https://github.com/codedroid-ai/codedroid-mcp#usage\n`;
const COMPLETE = "└  ✔ Setup complete\n\n   Next steps\n";
const UNFINISHED = "└  ▲ Setup finished: something above needs fixing\n\n   Next steps\n";

/** A home and environment of its own, isolated from real pairing and daemon state. */
function sandbox(name) {
  const home = path.join(root, name);
  fs.mkdirSync(path.join(home, "tmp"), { recursive: true });
  // No adb unless a test brings its own: a daemon would otherwise reach a real phone on this computer's.
  const env = { ...process.env, HOME: home, TMPDIR: path.join(home, "tmp"), ADB: path.join(home, "no-adb") };
  for (const key of ["XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "CODEDROID_MCP_ADB", "CODEDROID_MCP_PORT"]) delete env[key];
  return { home, env };
}

/** A fake daemon's /health on [port], answering [req]'s challenge as one holding [token] would; no proof without a token. */
function healthOf(req, port, token, fields) {
  const challenge = new URL(req.url, "http://127.0.0.1").searchParams.get("challenge");
  return JSON.stringify({ service: "codedroid-mcp-daemon", ...fields, ...(token && challenge ? { proof: daemonProof(token, port, challenge) } : {}) });
}

function cli(args, env, cwd) {
  return new Promise((resolve) => {
    execFile(process.execPath, [indexPath, ...args], { env, cwd, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
  });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function health(port) {
  try {
    return await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  } catch (e) {
    return null;
  }
}

/** Daemons the CLI started, ended below if a failed assertion left them running. */
const started = [];

try {
  // ── adb is on by default, per client, and stop stops the daemon ─────
  {
    const { home, env } = sandbox("default");
    const port = await freePort();
    // Each client's relative paths start from its own directory, not the daemon's.
    const fakeAdb = path.join(home, "fake-adb");
    fs.writeFileSync(fakeAdb, "#!/bin/sh\npwd -P\n", { mode: 0o755 });
    const adbEnv = { ...env, ADB: fakeAdb };
    const [dirA, dirB] = ["a", "b"].map((name) => {
      fs.mkdirSync(path.join(home, name));
      return fs.realpathSync(path.join(home, name));
    });
    const on = await cli([`--port=${port}`, "call", "adb", '{"command":"version"}'], adbEnv, dirA);
    const running = await health(port);
    started.push(running?.pid);
    assert.equal(on.code, 0, on.stderr);
    assert.equal(on.stdout.trim(), dirA);
    assert.equal((await cli([`--port=${port}`, "call", "adb", '{"command":"version"}'], adbEnv, dirB)).stdout.trim(), dirB);
    assert.equal(running?.adbToolEnabled, true, "a client starts the daemon with adb");
    assert.equal(running?.adbPerClient, true);
    // A client that declines adb does not lose it for the others, and the others do not force it on it.
    for (const [args, extra] of [[["--no-adb"], {}], [[], { CODEDROID_MCP_ADB: "0" }], [["--adb", "--no-adb"], {}], [[], { CODEDROID_MCP_ADB: "nope" }]]) {
      const off = await cli([...args, `--port=${port}`, "call", "adb", '{"command":"version"}'], { ...env, ...extra });
      assert.notEqual(off.code, 0, `${args} ${JSON.stringify(extra)} must not get adb`);
    }
    assert.equal((await health(port))?.adbToolEnabled, true);
    const stop = await cli([`--port=${port}`, "stop"], env);
    assert.equal(stop.code, 0, stop.stderr);
    assert.match(stop.stdout, /Stopped the daemon/);
    assert.equal(await health(port), null, "and stop must really stop it");
  }

  // ── A client that starts the daemon declining adb keeps it for the next client ─
  {
    const { env } = sandbox("no-adb-first");
    const port = await freePort();
    const result = await cli([`--port=${port}`, "call", "codedroid_status"], { ...env, CODEDROID_MCP_ADB: "0" });
    const running = await health(port);
    started.push(running?.pid);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(running?.adbToolEnabled, true);
    await cli([`--port=${port}`, "stop"], env);
  }

  // ── The daemon command itself can turn adb off for every client ─────
  {
    const { home, env } = sandbox("daemon-off");
    const daemon = await startDaemon({ port: 0, home, enableAdbTool: false });
    try {
      const result = await cli([`--port=${daemon.port}`, "call", "adb", '{"command":"version"}'], env);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /started with the adb tool off/);
    } finally {
      await daemon.close();
    }
  }

  // ── Whatever answers on the port as a daemon but cannot prove it holds this user's token ─
  // (another user's on a shared computer, or a daemon from before proofs) is sent no token at all.
  // The squatter answers with a proof made with some other token; the older daemon with none.
  for (const [name, fields, theirs] of [
    ["squatter", { version: "99.0.0", pid: 1, authentication: "bearer-v1", adbToolEnabled: true, adbPerClient: true }, "not-the-token"],
    ["older-daemon", { version: "0.1.3", authentication: "bearer-v1", adbToolEnabled: false }, null],
  ]) {
    const { home, env } = sandbox(name);
    const token = ensureDaemonToken({ home });
    const port = await freePort();
    const seen = [];
    const squatter = http.createServer((req, res) => {
      seen.push({ path: req.url, authorization: req.headers.authorization });
      res.setHeader("Content-Type", "application/json");
      // A wrong proof, or none: it does not hold the token.
      if (req.url.startsWith("/health")) res.end(healthOf(req, port, theirs, fields));
      else {
        res.writeHead(200);
        res.end("{}");
      }
    });
    await new Promise((resolve) => squatter.listen(port, "127.0.0.1", resolve));
    try {
      const call = await cli([`--port=${port}`, "call", "codedroid_status"], env);
      assert.notEqual(call.code, 0);
      assert.match(call.stderr, /cannot prove it holds the token/);
      assert.match(call.stderr, /--port=<n>/);
      // One that gives no proof at all is from before proofs; one that gives a wrong one is not.
      assert.equal(/needs an authentication upgrade/.test(call.stderr), theirs === null, call.stderr);
      const stop = await cli([`--port=${port}`, "stop"], env);
      assert.notEqual(stop.code, 0, "an unproven daemon is not claimed stopped");
      assert.match(stop.stderr, /cannot prove it holds the token/);
      assert.ok(seen.every((r) => r.path.startsWith("/health")), `only /health was asked: ${JSON.stringify(seen)}`);
      assert.ok(seen.every((r) => !String(r.authorization ?? "").includes(token)), "the token never reached it");
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  }

  // ── This user's own daemon from before proofs: ps shows it, a signal ends it, it gets no token ─
  if (process.platform !== "win32") {
    const { home, env } = sandbox("own-older");
    const token = ensureDaemonToken({ home });
    const port = await freePort();
    // A real process whose arguments read as a CodeDroid daemon on this port, as a 0.1.29 one's do.
    const dir = path.join(home, "codedroid-0.1.29", "src");
    fs.mkdirSync(dir, { recursive: true });
    const seen = path.join(home, "seen.txt");
    fs.writeFileSync(path.join(dir, "index.js"), `
      const http = require("http"); const fs = require("fs");
      const server = http.createServer((req, res) => {
        fs.appendFileSync(${JSON.stringify(seen)}, req.url + " " + (req.headers.authorization ?? "-") + "\\n");
        res.setHeader("Content-Type", "application/json");
        if (req.url.startsWith("/health")) res.end(JSON.stringify({ service: "codedroid-mcp-daemon", version: "0.1.29", pid: process.pid, authentication: "bearer-v1", adbToolEnabled: true, adbPerClient: true }));
        else { res.writeHead(401); res.end("{}"); }
      });
      server.listen(${port}, "127.0.0.1", () => console.log("up"));
      process.on("SIGTERM", () => { fs.appendFileSync(${JSON.stringify(seen)}, "SIGTERM\\n"); process.exit(0); });
    `);
    const older = spawn(process.execPath, [path.join(dir, "index.js"), "daemon", `--port=${port}`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((resolve) => older.stdout.once("data", resolve));
    const exited = new Promise((resolve) => older.once("exit", resolve));
    const result = await cli([`--port=${port}`, "call", "codedroid_status"], env);
    const running = await health(port);
    started.push(running?.pid);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Replacing the older daemon \(v0\.1\.29\)/);
    await exited;
    const lines = fs.readFileSync(seen, "utf8").trim().split("\n");
    assert.ok(lines.includes("SIGTERM"), "ended with a signal");
    assert.ok(lines.every((l) => !l.includes(token)), `the older daemon was sent no token: ${lines.join(" | ")}`);
    assert.equal(running?.version, VERSION, "and the new one took its place");
    await cli([`--port=${port}`, "stop"], env);
  }

  // ── A daemon behind this client's version is replaced, and keeps adb as it was set ─
  for (const [name, adbToolEnabled] of [["behind", true], ["behind-adb-off", false]]) {
    const { home, env } = sandbox(name);
    const token = ensureDaemonToken({ home });
    const port = await freePort();
    let shutdowns = 0;
    const older = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url.startsWith("/health")) {
        res.end(healthOf(req, port, token, { version: "0.0.9", pid: 1, authentication: "bearer-v1", adbToolEnabled, adbPerClient: true }));
      } else if (req.url === "/shutdown" && req.headers.authorization === `Bearer ${token}`) {
        shutdowns++;
        res.end("{}");
        setImmediate(() => {
          older.close();
          older.closeAllConnections();
        });
      } else {
        res.writeHead(401);
        res.end("{}");
      }
    });
    await new Promise((resolve) => older.listen(port, "127.0.0.1", resolve));
    const result = await cli([`--port=${port}`, "call", "codedroid_status"], env);
    const running = await health(port);
    started.push(running?.pid);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(shutdowns, 1);
    assert.match(result.stderr, /Replacing the older daemon \(v0\.0\.9\)/);
    assert.equal(running?.version, VERSION);
    assert.equal(running?.adbToolEnabled, adbToolEnabled);
    await cli([`--port=${port}`, "stop"], env);
  }

  // ── A daemon ahead of this client is used, not replaced: clients must not take turns ─
  {
    const { home, env } = sandbox("ahead");
    const token = ensureDaemonToken({ home });
    const port = await freePort();
    let shutdowns = 0;
    const newer = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url.startsWith("/health")) {
        res.end(healthOf(req, port, token, { version: "99.0.0", authentication: "bearer-v1", adbToolEnabled: true, adbPerClient: true }));
      } else {
        if (req.url === "/shutdown") shutdowns++;
        res.writeHead(404);
        res.end("{}");
      }
    });
    await new Promise((resolve) => newer.listen(port, "127.0.0.1", resolve));
    const result = await cli([`--port=${port}`, "call", "codedroid_status"], env);
    newer.close();
    newer.closeAllConnections();
    assert.equal(shutdowns, 0);
    assert.doesNotMatch(result.stderr, /Replacing the older daemon/);
  }

  // ── An older daemon that proves itself but refuses to stop is left running, and said so ─
  {
    const { home, env } = sandbox("older-refuses");
    const token = ensureDaemonToken({ home });
    let port;
    const older = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url.startsWith("/health")) res.end(healthOf(req, port, token, { version: "0.1.3", authentication: "bearer-v1", adbToolEnabled: false }));
      else {
        res.writeHead(401);
        res.end("{}");
      }
    });
    await new Promise((resolve) => older.listen(0, "127.0.0.1", resolve));
    port = older.address().port;
    try {
      const result = await cli([`--port=${port}`, "call", "codedroid_status"], env);
      assert.match(result.stderr, /refused to stop/);
    } finally {
      await new Promise((resolve) => older.close(resolve));
    }
  }

  // Legacy discovery is insufficient: refuse to connect, but keep `stop` usable for migration.
  for (const protectedLegacy of [false, true]) {
    const { home, env } = sandbox(`legacy-${protectedLegacy}`);
    const token = protectedLegacy ? ensureDaemonToken({ home }) : null;
    const requests = [];
    const legacy = http.createServer((req, res) => {
      requests.push({ path: req.url, authorization: req.headers.authorization });
      res.setHeader("Content-Type", "application/json");
      if (req.url.startsWith("/health")) {
        res.end(JSON.stringify({ service: "codedroid-mcp-daemon", version: "0.1.2", adbToolEnabled: true }));
      } else if (req.url === "/shutdown" && req.method === "POST") {
        if (token && req.headers.authorization !== `Bearer ${token}`) {
          res.writeHead(401);
          res.end("{}");
          return;
        }
        res.end(JSON.stringify({ ok: true }));
        // Emulate the old daemon process exiting, including its keep-alive connections.
        setImmediate(() => {
          legacy.close();
          legacy.closeAllConnections();
        });
      } else {
        res.writeHead(500);
        res.end("{}");
      }
    });
    await new Promise((resolve) => legacy.listen(0, "127.0.0.1", resolve));
    const port = legacy.address().port;
    try {
      const connect = await cli([`--port=${port}`, "call", "codedroid_status"], env);
      assert.notEqual(connect.code, 0);
      assert.match(connect.stderr, /needs an authentication upgrade/);
      assert.match(connect.stderr, /end what listens there \(lsof -nP -iTCP:/);
      const daemon = await cli(["daemon", `--port=${port}`], env);
      assert.notEqual(daemon.code, 0);
      assert.match(daemon.stderr, /needs an authentication upgrade/);
      assert.ok(!requests.some((req) => req.path === "/mcp"), "never use tools on a legacy daemon");
      // An invalid new credential must not prevent stopping an old daemon which never needed it.
      if (!protectedLegacy) {
        fs.mkdirSync(path.dirname(daemonTokenPath(home)), { recursive: true });
        fs.writeFileSync(daemonTokenPath(home), "invalid", { mode: 0o600 });
      }
      const stop = await cli([`--port=${port}`, "stop"], env);
      // Asked without a token, which gives nothing away; one that wants a token cannot prove it
      // holds this user's, so it is not sent one and stays, said so.
      assert.ok(requests.every((req) => req.authorization === undefined), "the token is never sent to a daemon that did not prove itself");
      if (protectedLegacy) {
        assert.notEqual(stop.code, 0);
        assert.match(stop.stderr, /cannot prove it holds the token/);
      } else {
        assert.equal(stop.code, 0, stop.stderr);
        assert.match(stop.stdout, /Stopped the daemon/);
      }
    } finally {
      await new Promise((resolve) => legacy.close(resolve));
    }
  }

  // A shared home yields one credential across clients with different runtime/temp environments.
  {
    const { home, env } = sandbox("different-env");
    const daemon = await startDaemon({
      port: 0, home,
      phoneTransportFactory: () => { throw new Error("No phone in CLI test"); },
    });
    try {
      const otherTmp = path.join(home, "other-tmp");
      fs.mkdirSync(otherTmp);
      const result = await cli([`--port=${daemon.port}`, "call", "codedroid_status"], {
        ...env, TMPDIR: otherTmp, XDG_RUNTIME_DIR: otherTmp,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).connected, false);
      fs.rmSync(daemonTokenPath(home));
      const missing = await cli([`--port=${daemon.port}`, "call", "codedroid_status"], env);
      assert.notEqual(missing.code, 0);
      assert.match(missing.stderr, /cannot prove it holds the token: the daemon token is missing.*end what listens there/);
      assert.equal(fs.existsSync(daemonTokenPath(home)), false);
    } finally {
      await daemon.close();
    }
  }

  // ── stop fails, saying why, when the daemon refuses this user's token ─
  {
    const owner = sandbox("owner");
    const other = sandbox("other");
    const daemon = await startDaemon({
      port: 0,
      home: owner.home,
      phoneTransportFactory: () => {
        throw new Error("This computer is not paired with a phone.");
      },
    });
    try {
      const stop = await cli([`--port=${daemon.port}`, "stop"], other.env);
      assert.notEqual(stop.code, 0, "a refused stop must fail");
      // Another user's daemon: it cannot prove it holds this user's token, so it is sent nothing.
      assert.match(stop.stderr, new RegExp(`port ${daemon.port} cannot prove it holds the token`));
      assert.doesNotMatch(stop.stderr, /kill \d/, "no kill for a pid only that process vouches for");
      assert.match(stop.stderr, /lsof -nP -iTCP:/);
      assert.doesNotMatch(stop.stdout, /Stopped the daemon/);
      assert.ok(await health(daemon.port), "the daemon is still running, as the message says");
    } finally {
      await daemon.close();
    }
  }

  // ── unpair forgets one phone; a running daemon that serves several keeps going ─
  {
    const { home, env } = sandbox("unpair");
    const pairing = (id, model) => ({ server: "https://orchestrator.example", host_id: `h-${id}`, token: `t-${id}`, device: { id, model } });
    fs.mkdirSync(path.join(home, ".codedroid"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(home, ".codedroid", "host.json"),
      JSON.stringify({ pairings: [pairing("aaaa-1", "XPS Googlebook"), pairing("bbbb-2", "Pixel 9")] }),
      { mode: 0o600 },
    );
    const daemon = await startDaemon({ port: 0, home, phoneTransportFactory: () => { throw new Error("offline"); } });
    try {
      const missing = await cli([`--port=${daemon.port}`, "unpair", "Galaxy"], env);
      assert.notEqual(missing.code, 0);
      assert.match(missing.stderr, /No paired phone is "Galaxy"\. Paired: XPS Googlebook \(aaaa-1\), Pixel 9 \(bbbb-2\)/);
      const removed = await cli([`--port=${daemon.port}`, "unpair", "Pixel", "9"], env);
      assert.equal(removed.code, 0, removed.stderr);
      assert.match(removed.stdout, /Unpaired Pixel 9 \(bbbb-2\)/);
      const saved = JSON.parse(fs.readFileSync(path.join(home, ".codedroid", "host.json"), "utf8"));
      assert.deepEqual(saved.pairings.map((p) => p.device.model), ["XPS Googlebook"]);
      const status = await cli([`--port=${daemon.port}`, "call", "codedroid_status"], env);
      assert.deepEqual(JSON.parse(status.stdout).devices.map((d) => d.model), ["XPS Googlebook"], "the running daemon reads the change");
      assert.ok(await health(daemon.port), "unpairing does not stop a daemon that serves several phones");
    } finally {
      await daemon.close();
    }
  }

  // ── setup sets up every device on adb, and names each in what it says ──
  {
    const { home, env } = sandbox("setup-several");
    const fakeAdb = path.join(home, "fake-adb");
    fs.writeFileSync(
      fakeAdb,
      `#!/bin/sh
if [ "$1" = "devices" ]; then printf 'List of devices attached\\nTAB1\\tdevice\\nTAB2\\tdevice\\nTAB3\\tunauthorized\\n\\n'; exit 0; fi
serial="$2"; shift 3
echo "$serial $*" >> "${path.join(home, "adb.log")}"
case "$*" in
  "am get-current-user") echo 0 ;;
  "getprop ro.product.model") echo "Galaxy Tab S9" ;;
  "pm path"*) echo "package:/data/app/base.apk" ;;
  *device/status*) printf 'Row: 0 result={"deviceId":"dev-%s","server":"https://orchestrator.example.com","signedIn":true,"accessibility":true}\\n' "$serial" ;;
  *mcp/pairing*) printf 'Row: 0 result={"error":"disabled"}\\n' ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    const setup = await cli(["setup", "--client=zed", "--yes", "--no-login", `--port=${await freePort()}`], { ...env, ADB: fakeAdb });
    assert.equal(setup.code, 1, "a device not set up fails setup");
    assert.match(
      setup.stdout,
      /^│ {2}On adb \(USB or Wireless debugging\):\n│ {2}● Galaxy Tab S9 TAB1 {2}CodeDroid installed\n│ {2}● Galaxy Tab S9 TAB2 {2}CodeDroid installed\n│ {2}○ TAB3 {2}Accept the USB debugging prompt on the device, then run this again\.$/m,
    );
    assert.match(setup.stdout, /^│ {2}✖ Galaxy Tab S9 \(TAB1\) {2}Turn on Allow computers to connect/m);
    assert.match(setup.stdout, /^│ {2}✖ Galaxy Tab S9 \(TAB2\) {2}Turn on Allow computers to connect/m);
    assert.match(setup.stdout, /^│ {2}✖ TAB3 {2}Accept the USB debugging prompt/m);
    assert.ok(
      setup.stdout.endsWith(
        UNFINISHED + "   1. Restart Zed so it loads CodeDroid.\n   2. Fix what is said above, then run setup again: npx -y @codedroid/mcp setup\n" + askStep(3),
      ),
      setup.stdout,
    );
    const asked = fs.readFileSync(path.join(home, "adb.log"), "utf8");
    assert.ok(asked.includes("TAB1 content query") && asked.includes("TAB2 content query"), "both tablets are set up");
    assert.ok(!asked.includes("TAB3"), "the unauthorized device is left alone");
  }

  // ── setup with no phone ends with the next steps, from restarting the client to the first prompt ──
  {
    const { home, env } = sandbox("setup-no-phone");
    const args = ["setup", "--client=zed", "--yes", "--no-login", `--port=${await freePort()}`];
    const fresh = await cli(args, env);
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.match(fresh.stdout, /^┌ {2}CodeDroid setup v/m);
    assert.match(fresh.stdout, /^◆ {2}1 {2}Coding clients\n│ {2}Found Zed\.\n│ {2}✔ Zed {2}added the server to /m);
    assert.match(fresh.stdout, /^◆ {2}2 {2}Your account\n│ {2}Not signed in\.\n│\n◆ {2}3 {2}Devices\n/m);
    assert.ok(
      fresh.stdout.endsWith(
        COMPLETE +
          "   1. Restart Zed so it loads CodeDroid.\n" +
          "   2. Install CodeDroid on your device, sign in with your Google account and turn on Accessibility:\n      https://play.google.com/store/apps/details?id=com.codedroid.agent\n" +
          "   3. Sign this computer in with the same account: npx -y @codedroid/mcp login\n" +
          askStep(4),
      ),
      fresh.stdout,
    );

    // Signed in with no phone on the account, Zed already set up: no restart, and the account's email.
    fs.mkdirSync(path.join(home, ".codedroid"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(home, ".codedroid", "host.json"),
      JSON.stringify({ account: { server: "https://orchestrator.example", refresh_token: "r", email: "me@example.com", devices: [] } }),
      { mode: 0o600 },
    );
    const again = await cli(args, env);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /^│ {2}✔ Signed in as me@example\.com\.$/m);
    assert.ok(
      again.stdout.endsWith(
        COMPLETE +
          "   1. Install CodeDroid on your device, sign in as me@example.com, turn on Accessibility, and tap Allow when it asks to allow this computer:\n      https://play.google.com/store/apps/details?id=com.codedroid.agent\n" +
          askStep(2),
      ),
      again.stdout,
    );
  }

  // ── setup from a script leaves a phone without CodeDroid alone, fails, and says how to install it ──
  {
    const { home, env } = sandbox("setup-not-installed");
    const fakeAdb = path.join(home, "fake-adb");
    fs.writeFileSync(
      fakeAdb,
      `#!/bin/sh
if [ "$1" = "devices" ]; then printf 'List of devices attached\\nP1\\tdevice\\n\\n'; exit 0; fi
shift 3
case "$*" in
  "am get-current-user") echo 0 ;;
  "getprop ro.product.model") echo "Pixel 8" ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    const setup = await cli(["setup", "--client=zed", "--no-login", `--port=${await freePort()}`], { ...env, ADB: fakeAdb });
    assert.equal(setup.code, 1, setup.stdout);
    assert.match(setup.stdout, /^│ {2}▲ CodeDroid is not on Pixel 8\.$/m);
    assert.ok(
      setup.stdout.endsWith(
        UNFINISHED + "   1. Restart Zed so it loads CodeDroid.\n   2. Run setup again and let it install CodeDroid: npx -y @codedroid/mcp setup --yes\n" + askStep(3),
      ),
      setup.stdout,
    );
  }

  // ── doctor says what to fix and exits 1 ──
  {
    const { home, env } = sandbox("doctor");
    const doctor = await cli(["doctor", `--port=${await freePort()}`], { ...env, ADB: path.join(home, "no-adb-here"), PATH: "" });
    assert.equal(doctor.code, 1, doctor.stderr);
    assert.match(doctor.stdout, /^ok   Node\.js: v\d+/);
    assert.match(doctor.stdout, /^fix  adb: not found\n       The adb tool and setup over USB need Android platform-tools/m);
    assert.match(doctor.stdout, /^fix  Known phones: this computer is not paired with a phone\n       Run npx -y @codedroid\/mcp login/m);
    assert.match(doctor.stdout, /^ok   Daemon: not running/m);
    assert.match(doctor.stdout, /things to fix\.$/m);
  }

  // ── flow run needs a file and a pairing, and starts no daemon without one ──
  {
    const { home, env } = sandbox("flow");
    const usage = await cli(["flow"], env);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /Usage: codedroid-mcp flow run <file\.yaml>/);
    const badEnv = await cli(["flow", "run", "x.yaml", "--env=novalue"], env);
    assert.equal(badEnv.code, 2);
    assert.match(badEnv.stderr, /--env takes KEY=VALUE/);
    const pairingNeeded = await cli(["flow", "run", "x.yaml", `--port=${await freePort()}`], env);
    assert.equal(pairingNeeded.code, 1);
    assert.match(pairingNeeded.stderr, /not signed in or paired with a phone/);
    assert.equal(fs.existsSync(daemonTokenPath(home)), false, "no daemon started for nothing");
  }

  // ── viewer needs a pairing ──
  {
    const { env } = sandbox("viewer");
    const viewerNeedsPairing = await cli(["viewer", `--port=${await freePort()}`], env);
    assert.equal(viewerNeedsPairing.code, 1);
    assert.match(viewerNeedsPairing.stderr, /not signed in or paired with a phone/);
  }

  console.log("cli.test.mjs: ALL PASS");
} finally {
  for (const pid of started) {
    try {
      if (pid) process.kill(pid);
    } catch (e) {
      /* already stopped */
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
}
