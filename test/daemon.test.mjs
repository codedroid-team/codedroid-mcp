/**
 * Daemon integration test — no phone required.
 *
 * A fake "phone" MCP server is wired in via InMemoryTransport where the real
 * RelayPhoneTransport would sit. Real Streamable HTTP clients then connect
 * to the daemon and must see the phone's instructions/tools and share the
 * single backend connection concurrently.
 *
 * Run: node test/daemon.test.mjs
 */
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { daemonTransport } from "../src/daemon-transport.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { startDaemon } from "../src/daemon.js";
import { isDaemonProof, newChallenge } from "../src/daemon-proof.js";
import { daemonTokenPath, readDaemonToken } from "../src/host.js";

const FAKE_INSTRUCTIONS = "FAKE PHONE INSTRUCTIONS — agents must see this at handshake.";
let phoneConnects = 0;
let inFlightCalls = 0;
let maxInFlightCalls = 0;

function makeFakePhoneTransport() {
  phoneConnects++;
  const phone = new Server(
    { name: "fake-phone", version: "9.9.9" },
    { capabilities: { tools: {} }, instructions: FAKE_INSTRUCTIONS },
  );
  phone.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "echo",
        description: "Echoes text back.",
        inputSchema: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
      },
      { name: "shell", description: "Run a shell command", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    ],
  }));
  phone.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "get_task") {
      // A task still running: get_task waits on it, off the screen.
      await new Promise((r) => setTimeout(r, 300));
      return { content: [{ type: "text", text: "task done" }] };
    }
    if (req.params.name === "shell") {
      const session = req.params._meta?.["com.codedroid/session"] ? "a session's" : "no session's";
      return { content: [{ type: "text", text: JSON.stringify({ exit_code: 0, stdout: `ran ${req.params.arguments.command} for ${session}`, stderr: "" }) }] };
    }
    inFlightCalls++;
    maxInFlightCalls = Math.max(maxInFlightCalls, inFlightCalls);
    await new Promise((r) => setTimeout(r, 50)); // simulate a slow screen action
    inFlightCalls--;
    return {
      content: [{ type: "text", text: `echo: ${req.params.arguments?.text}` }],
    };
  });

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  phone.connect(serverSide);
  return clientSide;
}

async function connectHttpClient(port, name, token) {
  const client = new Client({ name, version: "0.0.1" });
  const transport = daemonTransport(port, token);
  await client.connect(transport);
  return { client, transport };
}

/** The one phone these tests pair with; the daemon reads no host.json. */
const PAIRING = { server: "https://orchestrator.example", host_id: "h1", token: "t1", device: { id: "phone-1", model: "Pixel 5" } };

// A throwaway home so the daemon's token file lands in temp, not the real ~/.codedroid.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "codedroid-daemon-"));

const daemon = await startDaemon({
  port: 0,
  pairings: () => [PAIRING],
  phoneTransportFactory: makeFakePhoneTransport,
  log: () => {},
  enableAdbTool: false,
  home,
});

try {
  // ── Session 1: instructions + tools pass through ────────────────────
  const a = await connectHttpClient(daemon.port, "client-a", daemon.authToken);
  assert.equal(
    a.client.getInstructions(),
    FAKE_INSTRUCTIONS,
    "instructions must reach the client at handshake, unmodified when adb is off",
  );
  const toolsA = await a.client.listTools();
  // The phone's "echo" and the daemon's own codedroid_status; no adb with CODEDROID_MCP_ADB=0, but
  // the screencast, which then goes through CodeDroid alone. No phone "shell" either: Shell access
  // is off (PHONE_SHELL) until it ships.
  assert.deepEqual(
    toolsA.tools.map((t) => t.name).sort(),
    ["batch", "codedroid_devices", "codedroid_status", "echo", "install_apk", "record_start", "record_stop", "run_flow", "save_e2e_tests", "screencast"],
    "adb must not appear in tools/list when turned off",
  );

  const resultA = await a.client.callTool({
    name: "echo",
    arguments: { text: "hello-from-a" },
  });
  assert.equal(resultA.content[0].text, "echo: hello-from-a");

  // ── Session 2 concurrently: both must work, sharing ONE phone link ──
  const b = await connectHttpClient(daemon.port, "client-b", daemon.authToken);
  const [resA, resB] = await Promise.all([
    a.client.callTool({ name: "echo", arguments: { text: "again-a" } }),
    b.client.callTool({ name: "echo", arguments: { text: "again-b" } }),
  ]);
  assert.equal(resA.content[0].text, "echo: again-a");
  assert.equal(resB.content[0].text, "echo: again-b");
  assert.equal(phoneConnects, 1, "both sessions must share one phone connection");
  assert.equal(
    maxInFlightCalls,
    1,
    "tool calls must be serialized onto the single screen",
  );

  // ── A get_task waiting on a task holds up nobody's screen calls ────
  const order = [];
  await Promise.all([
    a.client.callTool({ name: "get_task", arguments: { task_id: "t1" } }).then(() => order.push("get_task")),
    new Promise((r) => setTimeout(r, 20))
      .then(() => b.client.callTool({ name: "echo", arguments: { text: "meanwhile" } }))
      .then(() => order.push("echo")),
  ]);
  assert.deepEqual(order, ["echo", "get_task"], "get_task must not queue screen calls behind it");

  // ── /health reflects reality ────────────────────────────────────────
  const health = await fetch(`http://127.0.0.1:${daemon.port}/health`).then((r) =>
    r.json(),
  );
  assert.equal(health.ok, true);
  assert.equal(health.service, "codedroid-mcp-daemon");
  assert.equal(health.phone, "connected");
  assert.equal(health.sessions, 2);
  assert.equal(health.adbToolEnabled, false, "/health must say adb is off");
  assert.equal(health.authentication, "bearer-v1", "unchanged, so clients from before proofs keep working");
  assert.ok(!("proof" in health), "no challenge, no proof");

  // ── /health proves the daemon holds this user's token, for a fresh challenge on its own port ─
  {
    const challenge = newChallenge();
    const proven = await fetch(`http://127.0.0.1:${daemon.port}/health?challenge=${challenge}`).then((r) => r.json());
    assert.ok(isDaemonProof(daemon.authToken, daemon.port, challenge, proven.proof), "the daemon's proof verifies");
    assert.ok(!isDaemonProof("another-users-token", daemon.port, challenge, proven.proof), "only with the same token");
    assert.ok(!isDaemonProof(daemon.authToken, daemon.port + 1, challenge, proven.proof), "a proof is for its own port");
    assert.ok(!isDaemonProof(daemon.authToken, daemon.port, newChallenge(), proven.proof), "and its own challenge");
    const odd = await fetch(`http://127.0.0.1:${daemon.port}/health?challenge=not-hex`).then((r) => r.json());
    assert.ok(!("proof" in odd), "a malformed challenge gets no proof");
  }
  assert.ok(!("error" in health), "connection errors belong behind authentication");
  assert.ok(!("device" in health), "/health must not leak the phone's id/model/server");

  // ── The per-daemon token gates /mcp ─────────────────────────────────
  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "probe", version: "0" } },
  });
  const initHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const noToken = await fetch(`http://127.0.0.1:${daemon.port}/mcp`, { method: "POST", headers: initHeaders, body: initBody });
  assert.equal(noToken.status, 401, "/mcp without the bearer token must be refused");
  const badToken = await fetch(`http://127.0.0.1:${daemon.port}/mcp`, {
    method: "POST",
    headers: { ...initHeaders, authorization: "Bearer not-the-token" },
    body: initBody,
  });
  assert.equal(badToken.status, 401, "/mcp with a wrong token must be refused");
  const noTokenShutdown = await fetch(`http://127.0.0.1:${daemon.port}/shutdown`, { method: "POST" });
  assert.equal(noTokenShutdown.status, 401, "/shutdown without the token must be refused");
  assert.match((await noToken.json()).error, /~\/\.codedroid\/daemon-token.*update it/, "a 401 says how to fix it");
  assert.equal(health.pid, process.pid, "/health names the daemon's process, for stop's message");

  // Every MCP method must check credentials even when the session id is valid.
  for (const method of ["POST", "GET", "DELETE"]) {
    for (const authorization of [null, "Bearer wrong-token"]) {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/mcp`, {
        method,
        headers: {
          ...initHeaders,
          "mcp-session-id": a.transport.sessionId,
          ...(authorization ? { authorization } : {}),
        },
        ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) } : {}),
      });
      assert.equal(response.status, 401, `${method} must authenticate existing sessions`);
      await response.arrayBuffer();
    }
  }
  const badShutdown = await fetch(`http://127.0.0.1:${daemon.port}/shutdown`, {
    method: "POST", headers: { authorization: "Bearer wrong-token" },
  });
  assert.equal(badShutdown.status, 401);
  await badShutdown.arrayBuffer();

  // ── Non-loopback Host header is rejected ────────────────────────────
  // (fetch/undici silently strips a custom Host header, so use raw http.)
  const forbiddenStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: daemon.port,
        path: "/health",
        method: "GET",
        headers: { Host: "evil.example.com" },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(forbiddenStatus, 403, "DNS-rebinding style requests must be blocked");

  // ── Origin gating: a browser's opaque "null" origin is rejected; loopback passes ──
  const statusForOrigin = (origin) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: daemon.port, path: "/health", method: "GET", headers: { Origin: origin } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
  assert.equal(await statusForOrigin("null"), 403, "an opaque (null) Origin must be blocked");
  assert.equal(await statusForOrigin("https://evil.example.com"), 403, "a cross-site Origin must be blocked");
  assert.equal(await statusForOrigin("http://localhost:9999"), 200, "a loopback Origin is allowed");

  // ── Bad session id → clean JSON-RPC error, not a crash ─────────────
  const bad = await fetch(`http://127.0.0.1:${daemon.port}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-session-id": "nonexistent",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${daemon.authToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
  });
  assert.equal(bad.status, 404, "a session the daemon does not have is 404, which tells clients to initialize again");

  // ── Clean session teardown ──────────────────────────────────────────
  await a.transport.terminateSession();
  await a.client.close();
  await b.client.close();
  const closedHealth = await fetch(`http://127.0.0.1:${daemon.port}/health`).then((r) => r.json());
  assert.equal(closedHealth.sessions, 0, "closing clients must release their daemon sessions");

} finally {
  await daemon.close();
}

// ── By default the daemon serves adb ──────────────────────────────────
// Separate daemon rather than a flag on the one above: the gate is a
// construction-time decision, and this proves both sides of it.
const armed = await startDaemon({
  port: 0,
  pairings: () => [PAIRING],
  phoneTransportFactory: makeFakePhoneTransport,
  log: () => {},
  // Shell access on, as it will ship, so adb can run the phone's shell (it ships off: PHONE_SHELL).
  phoneShell: true,
  home,
});

try {
  assert.equal(armed.authToken, daemon.authToken, "a restarted daemon keeps the user's token");
  const c = await connectHttpClient(armed.port, "client-c", armed.authToken);
  const tools = await c.client.listTools();
  assert.deepEqual(
    tools.tools.map((t) => t.name).sort(),
    ["adb", "batch", "codedroid_devices", "codedroid_setup_phone", "codedroid_status", "echo", "install_apk", "record_start", "record_stop", "run_flow", "save_e2e_tests", "screencast"],
    "the daemon merges the host-side adb tool into tools/list, which runs the phone's shell itself",
  );

  // The daemon gives adb its phones, so `device` picks one through a real session. save_to survives
  // the same trip, with stdout's bytes intact.
  const fakeAdbDir = fs.mkdtempSync(path.join(os.tmpdir(), "codedroid-fake-adb-"));
  const fakeAdb = path.join(fakeAdbDir, "adb");
  const modelWord = PAIRING.device.model.replace(/[^A-Za-z0-9]+/g, "_");
  fs.writeFileSync(
    fakeAdb,
    `#!/bin/sh\ncase "$*" in\n  "devices -l") printf 'List of devices attached\\nSER1 device model:${modelWord} transport_id:1\\n' ;;\n  *screencap*) printf '\\211PNG\\000' ;;\n  *) echo "args: $*" ;;\nesac\n`,
    { mode: 0o755 },
  );
  process.env.ADB = fakeAdb;
  try {
    const ran = await c.client.callTool({ name: "adb", arguments: { command: "shell ls", device: PAIRING.device.model } });
    assert.equal(ran.isError, undefined);
    assert.equal(ran.content[0].text, "args: -s SER1 shell ls");
    const shot = path.join(fakeAdbDir, "shot.png");
    const kept = await c.client.callTool({ name: "adb", arguments: { command: "exec-out screencap -p", save_to: shot } });
    assert.equal(kept.isError, undefined);
    assert.deepEqual(fs.readFileSync(shot), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
    // A phone adb cannot see runs the command itself, as the calling session's.
    fs.writeFileSync(fakeAdb, `#!/bin/sh\necho 'adb: no devices/emulators found' >&2\nexit 1\n`, { mode: 0o755 });
    const routed = await c.client.callTool({ name: "adb", arguments: { command: "shell id" } });
    assert.equal(routed.isError, undefined);
    assert.equal(routed.content[0].text, "ran id for a session's");
  } finally {
    delete process.env.ADB;
    fs.rmSync(fakeAdbDir, { recursive: true, force: true });
  }

  const armedHealth = await fetch(`http://127.0.0.1:${armed.port}/health`).then((r) =>
    r.json(),
  );
  assert.equal(armedHealth.adbToolEnabled, true, "/health must advertise the armed state");

  // The phone can't describe a tool it never sees, so the daemon appends a short
  // line about it — otherwise agents never learn there is a second channel. The
  // detail lives in the tool description; the handshake is size-capped.
  const armedInstructions = c.client.getInstructions();
  assert.ok(
    armedInstructions.startsWith(FAKE_INSTRUCTIONS),
    "the phone's instructions must come first and stay unedited",
  );
  assert.match(armedInstructions, /`adb`/, "adb guidance must reach the client");
  assert.match(armedInstructions, /com\.codedroid\.agent/, "agents must be told not to force-stop CodeDroid");
  const appendedBytes =
    Buffer.byteLength(armedInstructions, "utf8") - Buffer.byteLength(FAKE_INSTRUCTIONS, "utf8");
  assert.ok(
    appendedBytes <= 402, // 400-byte adb line + the "\n\n" separator
    `the daemon appended ${appendedBytes} bytes; the phone's 1,600 + this must stay under 2,000`,
  );

  await c.client.close();
  armed.phones.select()[0].manager.lastError = "Private relay URL: https://private.example/";
  const privateHealth = await fetch(`http://127.0.0.1:${armed.port}/health`).then((r) => r.json());
  assert.ok(!JSON.stringify(privateHealth).includes("private.example"));
  fs.rmSync(daemonTokenPath(home));
  await fetch(`http://127.0.0.1:${armed.port}/health`).then((r) => r.json());
  assert.equal(readDaemonToken({ home }), null, "discovery does not recreate deleted credentials");
  console.log("daemon.test.mjs: ALL PASS");
} finally {
  await armed.close();
  fs.rmSync(home, { recursive: true, force: true });
}
