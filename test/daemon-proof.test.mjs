/**
 * How a client tells this user's daemon from whatever else answers on its port (daemon-proof.js).
 *
 * Run: node test/daemon-proof.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { checkDaemon, CHALLENGE, daemonProof, isDaemonProof, isOwnDaemonProcess, newChallenge, provenFetch } from "../src/daemon-proof.js";
import { ensureDaemonToken } from "../src/host.js";

// ── A proof answers one challenge, on one port, for one token ─────────
{
  const challenge = newChallenge();
  assert.match(challenge, CHALLENGE);
  assert.notEqual(newChallenge(), challenge, "fresh every time");
  const proof = daemonProof("token", 4826, challenge);
  assert.ok(isDaemonProof("token", 4826, challenge, proof));
  assert.ok(!isDaemonProof("other", 4826, challenge, proof));
  assert.ok(!isDaemonProof("token", 4827, challenge, proof));
  assert.ok(!isDaemonProof("token", 4826, newChallenge(), proof));
  assert.ok(!isDaemonProof(null, 4826, challenge, proof), "no token, nothing proven");
  assert.ok(!isDaemonProof("token", 4826, challenge, undefined));
  assert.ok(!isDaemonProof("token", 4826, challenge, proof.slice(1)));
}

// ── A daemon too old to prove itself is this user's only if ps says so ─
{
  const ps = (line) => () => line;
  const own = { defaultPort: 4826, uid: 501 };
  const daemon = "/usr/local/bin/node /Users/m/.npm/_npx/x/node_modules/@codedroid/mcp/src/index.js daemon";
  assert.ok(isOwnDaemonProcess(42, 4826, { ...own, run: ps(`  501 ${daemon} --port=4826 --adb\n`) }));
  assert.ok(!isOwnDaemonProcess(42, 4826, { ...own, run: ps(`501 ${daemon}`) }), "no --port: its port may be CODEDROID_MCP_PORT's, so not known");
  assert.ok(!isOwnDaemonProcess(42, 4826, { ...own, run: ps(`502 ${daemon} --port=4826`) }), "another user's");
  assert.ok(!isOwnDaemonProcess(42, 4826, { ...own, run: ps(`501 ${daemon} --port=4900`) }), "this user's on another port");
  assert.ok(!isOwnDaemonProcess(42, 4826, { ...own, run: ps("501 /usr/bin/python3 -m http.server 4826") }), "not a CodeDroid daemon");
  assert.ok(!isOwnDaemonProcess(42, 4826, { ...own, run: () => { throw new Error("no such process"); } }));
  assert.ok(!isOwnDaemonProcess(42, 4826, { ...own, run: ps("") }));
  assert.ok(!isOwnDaemonProcess(1, 4826, { ...own, run: ps(`501 ${daemon}`) }), "never pid 1");
  assert.ok(!isOwnDaemonProcess(undefined, 4826, { ...own, run: ps(`501 ${daemon}`) }));
  assert.ok(!isOwnDaemonProcess(42, 4826, { defaultPort: 4826, uid: null, run: ps(`501 ${daemon}`) }), "no uid (Windows): never");
}

// ── Every request goes only to a daemon that has just proven itself ──
{
  const sent = [];
  const send = async (url) => { sent.push(url); return "answer"; };
  let answers = { proven: true };
  const checks = [];
  const check = async (port, { token }) => { checks.push([port, token]); return answers; };
  const guarded = provenFetch(4826, "token", { check, send });
  assert.equal(await guarded("http://127.0.0.1:4826/mcp", {}), "answer");
  assert.equal(await guarded("http://127.0.0.1:4826/mcp", {}), "answer");
  assert.deepEqual(checks, [[4826, "token"], [4826, "token"]], "a proof before each request");
  // The port changed hands between two requests: nothing is sent, as a refused connection.
  answers = { proven: false };
  await assert.rejects(guarded("http://127.0.0.1:4826/mcp", {}), (e) => e.cause?.code === "ECONNREFUSED" && /does not prove/.test(e.cause.message));
  answers = null;
  await assert.rejects(guarded("http://127.0.0.1:4826/mcp", {}), (e) => e.cause?.code === "ECONNREFUSED" && /does not answer/.test(e.cause.message));
  assert.equal(sent.length, 2, "the unproven requests never left");
}

// ── A daemon on its first start makes the token while the client waits for its answer ─
// The client must check the proof against the token as it is once the answer came, not as it was
// before asking: CI saw "cannot prove it holds the token" from the daemon the client had just started.
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-proof-"));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  const serve = (tokenFor) =>
    http.createServer((req, res) => {
      const challenge = new URL(req.url, "http://127.0.0.1").searchParams.get("challenge");
      const token = tokenFor();
      res.end(JSON.stringify({ service: "codedroid-mcp-daemon", proof: daemonProof(token, req.socket.localPort, challenge) }));
    });
  const listen = async (server) => {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return server.address().port;
  };
  try {
    const firstStart = serve(() => ensureDaemonToken({ home }));
    const port = await listen(firstStart);
    assert.equal((await checkDaemon(port))?.proven, true, "the token made during the answer proves the daemon");
    assert.equal((await checkDaemon(port, { token: "0".repeat(64) }))?.proven, false, "a token passed in is the one checked");
    assert.equal((await checkDaemon(port, { token: null }))?.proven, false, "an explicit null is no token");
    firstStart.close();
    // Refused case: a daemon holding another token stays unproven, file or no file.
    const squatter = serve(() => "f".repeat(64));
    const squatPort = await listen(squatter);
    assert.equal((await checkDaemon(squatPort))?.proven, false, "another token proves nothing");
    squatter.close();
  } finally {
    process.env.HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

console.log("daemon-proof: ok");
