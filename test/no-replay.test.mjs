/**
 * A tool call is never replayed, and failures reach the model as tool errors — no phone.
 *
 * Run: node test/no-replay.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { startDaemon } from "../src/daemon.js";

// A throwaway home so each daemon's token file lands in temp, not the real ~/.codedroid.
/** The one phone these tests pair with; the daemon reads no host.json. */
const PAIRING = { server: "https://orchestrator.example", host_id: "h1", token: "t1", device: { id: "phone-1", model: "Pixel 5" } };

const home = fs.mkdtempSync(path.join(os.tmpdir(), "codedroid-daemon-"));

async function connect(port, token) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

// ── The link drops while a tap is in flight: one tap, and the model is told ─
{
  let taps = 0;
  const factory = () => {
    const phone = new Server({ name: "phone", version: "1" }, { capabilities: { tools: {} } });
    phone.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "tap", inputSchema: { type: "object", properties: {} } }],
    }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    phone.setRequestHandler(CallToolRequestSchema, async () => {
      taps++;
      // The tap happened; its answer is lost with the link.
      await serverSide.close();
      return new Promise(() => {});
    });
    phone.connect(serverSide);
    return clientSide;
  };
  const daemon = await startDaemon({ port: 0, pairings: () => [PAIRING], phoneTransportFactory: factory, enableAdbTool: false, home });
  try {
    const client = await connect(daemon.port, daemon.authToken);
    const result = await client.callTool({ name: "tap", arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /may or may not have happened/);
    assert.equal(taps, 1, "the tap must not be replayed on a new link");
    await client.close();
  } finally {
    await daemon.close();
  }
}

// ── No phone: the session still opens, and a phone tool says why ──────
{
  const factory = () => {
    throw new Error("This computer is not paired with a phone.");
  };
  const daemon = await startDaemon({ port: 0, pairings: () => [PAIRING], phoneTransportFactory: factory, enableAdbTool: false, home });
  try {
    const client = await connect(daemon.port, daemon.authToken);
    assert.match(client.getInstructions(), /not connected yet: This computer is not paired/);
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["codedroid_devices", "codedroid_status", "install_apk", "batch", "record_start", "record_stop", "run_flow", "save_e2e_tests", "screencast"]);
    const call = await client.callTool({ name: "get_screen", arguments: {} });
    assert.equal(call.isError, true);
    assert.match(call.content[0].text, /not connected: This computer is not paired/);
    const status = JSON.parse((await client.callTool({ name: "codedroid_status", arguments: {} })).content[0].text);
    assert.equal(status.connected, false);
    assert.match(status.problem, /not paired/);
    await client.close();
  } finally {
    await daemon.close();
  }
}

// ── A phone still waiting on Allow: the session opens without waiting it out ─
{
  let allow;
  const allowed = new Promise((resolve) => (allow = resolve));
  const factory = async () => {
    await allowed;
    const phone = new Server({ name: "phone", version: "1" }, { capabilities: { tools: {} }, instructions: "PHONE RULES" });
    phone.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "get_screen", inputSchema: { type: "object", properties: {} } }],
    }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    phone.connect(serverSide);
    return clientSide;
  };
  const daemon = await startDaemon({ port: 0, pairings: () => [PAIRING], phoneTransportFactory: factory, enableAdbTool: false, home });
  try {
    const started = Date.now();
    const client = await connect(daemon.port, daemon.authToken);
    let changed = false;
    client.setNotificationHandler(
      (await import("@modelcontextprotocol/sdk/types.js")).ToolListChangedNotificationSchema,
      () => void (changed = true),
    );
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["codedroid_devices", "codedroid_status", "install_apk", "batch", "record_start", "record_stop", "run_flow", "save_e2e_tests", "screencast"]);
    assert.ok(Date.now() - started < 8_000, "neither initialize nor tools/list waits for the tap");
    allow();
    const status = JSON.parse((await client.callTool({ name: "codedroid_status", arguments: {} })).content[0].text);
    assert.equal(status.connected, true);
    assert.equal(status.instructions, "PHONE RULES", "the phone's rules reach a session that opened before it");
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(changed, "the session hears that the phone's tools arrived");
    assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), ["batch", "codedroid_devices", "codedroid_status", "get_screen", "install_apk", "record_start", "record_stop", "run_flow", "save_e2e_tests", "screencast"]);
    await client.close();
  } finally {
    await daemon.close();
  }
}

fs.rmSync(home, { recursive: true, force: true });
console.log("no-replay.test.mjs: ALL PASS");
