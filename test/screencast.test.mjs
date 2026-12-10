/**
 * The screencast (screencast.js) against a fake adb and a fake scrcpy-server: the phone is named
 * as other tools name it or by its adb serial, the server is pushed, forwarded to and run, its
 * stream reaches the page's WebSocket as it is, a viewer joining late gets what it needs to decode
 * first, the page's input reaches the control socket unless the phone's lease says no, the tool's
 * three actions, what the page refuses, and that stopping cleans up. Then a phone off adb, through
 * a fake CodeDroid (relay-cast.js): screenshots, then video, acknowledged; input as gestures; an
 * older CodeDroid; the phone ending the cast.
 *
 * Run: node test/screencast.test.mjs
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import WebSocket from "ws";
import { scrollGesture, thinPoints } from "../src/relay-cast.js";
import { ScreencastHub, createScreencastTool, pageInput, parseDevicesLong, textMessages } from "../src/screencast.js";
import { CODEC_H264, framePacket, keyMessage, resetVideoMessage, sessionPacket, touchMessage } from "../src/scrcpy-stream.js";

// ---------------------------------------------------------------- a fake phone with scrcpy-server

const CONFIG = Buffer.from("0000000167 42c01e 0000000168ce3c80".replace(/ /g, ""), "hex");
const KEY = Buffer.concat([Buffer.from("0000000165b8", "hex"), Buffer.alloc(200, 1)]);
const DELTA = Buffer.concat([Buffer.from("0000000161e0", "hex"), Buffer.alloc(20, 2)]);
const JPEG = Buffer.from("ffd8ffe000104a464946", "hex");
const kind = (buffer) => {
  const high = buffer.readUInt32BE(0);
  return high & 0x80000000 ? "session" : high & 0x40000000 ? "config" : high & 0x20000000 ? "key" : "delta";
};

/**
 * scrcpy-server's socket with control on: the first connection (video) gets the dummy byte; once
 * the second (control) connects, the video one gets the handshake and the first frames, then what
 * the test says. What arrives on the control socket is kept.
 */
class FakeServer {
  constructor() {
    this.listening = null;
    this.sockets = [];
    this.pts = 1_000_000;
    this.control = Buffer.alloc(0);
  }

  async listen() {
    this.listening = net.createServer((socket) => {
      if (this.sockets.length) {
        socket.on("data", (chunk) => (this.control = Buffer.concat([this.control, chunk])));
        const video = this.sockets[0];
        const name = Buffer.alloc(64);
        name.write("sdk_gphone64_arm64");
        const codec = Buffer.alloc(4);
        codec.writeUInt32BE(CODEC_H264);
        video.write(Buffer.concat([name, codec, sessionPacket({ width: 576, height: 1280 }), framePacket({ config: true, keyFrame: false, pts: 0, data: CONFIG })]));
        video.write(this.frame(true));
        this.sockets.push(socket);
        return;
      }
      this.sockets.push(socket);
      socket.write(Buffer.from([0]));
    });
    await new Promise((resolve) => this.listening.listen(0, "127.0.0.1", resolve));
    return this.listening.address().port;
  }

  frame(keyFrame) {
    this.pts += 33_333;
    return framePacket({ config: false, keyFrame, pts: this.pts, data: keyFrame ? KEY : DELTA });
  }

  send(buffer) {
    for (const socket of this.sockets) socket.write(buffer);
  }

  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.listening?.close(resolve));
  }
}

const adbCalls = [];
const children = [];
const servers = new Map();
const allServers = [];
const EMULATOR = "emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1\n";
/** The emulator's line in `adb devices -l`: "" while it is unplugged. */
let emulatorLine = EMULATOR;
const SAMSUNG = "R5CT1          device usb:1-1 product:e1q model:SM_S921U device:e1q transport_id:2\n";
/** The Samsung's line: "" while it is unplugged. */
let samsungLine = SAMSUNG;
/** Recovery at test speed. */
const FAST = { windowMs: 400, delays: [20], upgradeMs: 50, upgradeRetryMs: 200 };
/** adb as phone-setup.js adbRunner gives it: args to output. `forward` opens a real port, as adb does, where the fake server will listen. */
const adb = async (args, { serial } = {}) => {
  adbCalls.push({ serial, args });
  if (args[0] === "devices") {
    return `List of devices attached\n${emulatorLine}${samsungLine}`;
  }
  if (args[0] === "push") return "1 file pushed";
  if (args[0] === "forward" && args[1] === "tcp:0") {
    const server = new FakeServer();
    servers.set(serial, server);
    allServers.push(server);
    return `${await server.listen()}\n`;
  }
  if (args[0] === "forward" && args[1] === "--remove") return "";
  throw new Error(`unexpected adb ${args.join(" ")}`);
};
/** `adb shell app_process ...` as a process the hub holds; killing it ends the fake server, as cleanup=true does. */
const spawnShell = (serial, command) => {
  const child = new EventEmitter();
  child.serial = serial;
  child.command = command;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    servers.get(serial)?.close();
    setImmediate(() => child.emit("exit", null));
  };
  children.push(child);
  return child;
};

const pairings = [
  { server: "https://s", host_id: "h1", token: "t1", device: { id: "dev-pixel", model: "Pixel 9" } },
  { server: "https://s", host_id: "h2", token: "t2", device: { id: "dev-s24", model: "Samsung SM-S921U" }, serial: "R5CT1" },
];
/** What the Samsung's CodeDroid says of its lease (device_info), for the page's input over adb. */
let samsungInfo = { status: "available", lease: null, task_running: null };
const deviceInfoCalls = [];
const samsungLink = {
  request: async (request) => {
    deviceInfoCalls.push(request.params.name);
    return { content: [{ type: "text", text: JSON.stringify(samsungInfo) }] };
  },
};
const phones = { sync: () => pairings.map((pairing) => ({ pairing, manager: { current: pairing.device.id === "dev-s24" ? samsungLink : null } })) };

const hub = new ScreencastHub({ phones, adb, spawnShell, serverJar: async () => "/fake/scrcpy-server", idleMs: 300, recovery: FAST });
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (!hub.handleRequest(req, res, url)) res.writeHead(404).end();
});
server.on("upgrade", (req, socket, head) => {
  if (!hub.handleUpgrade(req, socket, head)) socket.destroy();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
hub.baseUrl = `http://127.0.0.1:${port}`;
const tool = createScreencastTool(hub);

const packetsOf = (ws, count) =>
  new Promise((resolve) => {
    const got = [];
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return;
      got.push(kind(data));
      if (got.length === count) resolve(got);
    });
  });
const open = (url, headers = {}) => {
  const ws = new WebSocket(`${url.replace("http", "ws")}ws`, { origin: `http://127.0.0.1:${port}`, headers });
  return ws;
};
const closed = (ws) => new Promise((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));

try {
  // `adb devices -l` parts its columns with spaces, and adb's chatter is not a device.
  assert.deepEqual(parseDevicesLong("List of devices attached\n* daemon started successfully\nemulator-5554   device product:x model:sdk_gphone64_arm64 device:y\nR5CT1\toffline\n"), [
    { serial: "emulator-5554", state: "device", model: "sdk_gphone64_arm64" },
    { serial: "R5CT1", state: "offline", model: null },
  ]);

  // Naming the phone: an adb serial outright; a pairing, by its model on adb; two paired and none named.
  assert.deepEqual(await hub.targetFor("emulator-5554"), { kind: "adb", key: "emulator-5554", serial: "emulator-5554", model: "sdk_gphone64_arm64", pairing: null, label: "sdk_gphone64_arm64" });
  assert.equal((await hub.targetFor("samsung")).serial, "R5CT1", "a pairing found by the model adb lists");
  const bySerial = await hub.targetFor("R5CT1");
  assert.equal(bySerial.pairing?.device.id, "dev-s24", "a paired phone named by its serial keeps its pairing, so its lease is asked");
  assert.equal(bySerial.label, "Samsung SM-S921U (dev-s24)");
  await assert.rejects(hub.targetFor(), /2 phones are paired; say which with device/);
  await assert.rejects(hub.targetFor("pixel"), /Pixel 9 \(dev-pixel\) is not on this computer's adb \(on adb: emulator-5554 \(sdk_gphone64_arm64\), R5CT1 \(SM_S921U\)\)/);
  await assert.rejects(hub.targetFor("nope"), /No paired phone is "nope"\..* On adb: emulator-5554 \(sdk_gphone64_arm64\), R5CT1 \(SM_S921U\)\./);
  assert.equal((await hub.targetFor("gphone64")).serial, "emulator-5554", "an unpaired device on adb, by its model");

  // What the page may send: checked, or dropped.
  assert.deepEqual(pageInput({ type: "touch", action: "down", x: 0.5, y: 1 }), { type: "touch", action: "down", x: 0.5, y: 1 });
  assert.equal(pageInput({ type: "touch", action: "down", x: 1.5, y: 0 }), null, "off the picture");
  assert.equal(pageInput({ type: "touch", action: "poke", x: 0, y: 0 }), null);
  assert.equal(pageInput({ type: "key", key: "power" }), null, "only back, home, recents, enter, backspace");
  assert.equal(pageInput({ type: "text", text: "" }), null);
  assert.equal(pageInput({ type: "text", text: "x".repeat(1001) }), null);
  assert.equal(pageInput({ type: "scroll", x: 0.5, y: 0.5, dx: 0, dy: Infinity }), null);
  assert.equal(pageInput("tap"), null);
  assert.deepEqual(pageInput({ type: "sync" }), { type: "sync" }, "a page whose decoder failed asks for a key frame");
  // Text over adb: printable ASCII typed in pieces of at most 300 bytes, anything else pasted.
  assert.deepEqual(textMessages("a".repeat(301)).map((m) => [m[0], m.readUInt32BE(1)]), [[1, 300], [1, 1]]);
  assert.equal(textMessages("héllo")[0][0], 9, "pasted through the clipboard");

  // Nothing runs yet.
  assert.equal((await tool.handler({ action: "status" })).content[0].text, "No screencast is running.");
  assert.equal((await tool.handler({ action: "stop" })).content[0].text, "No screencast was running.");
  assert.match((await tool.handler({ action: "dance" })).content[0].text, /action is start, stop or status/);
  assert.match((await tool.handler({ device: "emulator-5554", max_fps: 0 })).content[0].text, /max_fps takes a whole number from 1 to 60/);
  assert.equal(children.length, 0, "a bad setting starts nothing");

  // Start: push, forward, run, and the first frame before the reply.
  const started = await tool.handler({ device: "emulator-5554", max_fps: 15, max_size: 720 });
  assert.equal(started.isError, undefined, started.content[0].text);
  assert.match(started.content[0].text, /^Streaming sdk_gphone64_arm64 \(sdk_gphone64_arm64, 576x1280, h264 up to 15 fps over adb\) at\nhttp:\/\/127\.0\.0\.1:\d+\/cast\/[0-9a-f]{32}\/\n/);
  const url = /https?:\/\/\S+/.exec(started.content[0].text)[0];
  assert.deepEqual(
    adbCalls.filter((c) => c.serial === "emulator-5554").map((c) => c.args.slice(0, 2)),
    [["push", "/fake/scrcpy-server"], ["forward", "tcp:0"]],
  );
  assert.equal(adbCalls.find((c) => c.args[0] === "push").args[2], "/data/local/tmp/codedroid-scrcpy-server.jar");
  assert.match(adbCalls.find((c) => c.args[0] === "forward").args[2], /^localabstract:scrcpy_[0-7][0-9a-f]{7}$/, "a 31-bit scid");
  assert.equal(children.length, 1);
  assert.equal(children[0].serial, "emulator-5554");
  assert.match(children[0].command, /app_process \/ com\.genymobile\.scrcpy\.Server 5\.0\.1 .*control=true clipboard_autosync=false .*max_size=720 max_fps=15 /);

  // Starting again is the same cast.
  const again = await tool.handler({ device: "sdk_gphone64_arm64" });
  assert.match(again.content[0].text, /^Already streaming/);
  assert.ok(again.content[0].text.includes(url), "the same URL");
  assert.equal(children.length, 1);

  // The page.
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /VideoDecoder/);
  assert.match(html, /createImageBitmap/, "it shows screenshots too");
  assert.match(html, /pointerdown/, "and takes input");
  assert.equal((await fetch(`http://127.0.0.1:${port}/cast/${"0".repeat(32)}/`)).status, 404, "a wrong token");
  assert.equal((await fetch(url, { headers: { Origin: "https://evil.example" } })).status, 403, "a cross-origin page");
  assert.equal((await fetch(`${url}ws`)).status, 426, "the socket path over plain HTTP");

  // A viewer: the hello, then the display size, the config, the key frame, then live frames in order.
  const fake = servers.get("emulator-5554");
  const first = open(url);
  // Listening from the start: the hello and the replay come together.
  const helloSaid = new Promise((resolve) => first.once("message", (data) => resolve(JSON.parse(data))));
  const replay = packetsOf(first, 5);
  const hello = await helloSaid;
  assert.equal(hello.type, "hello");
  assert.equal(hello.mode, "h264");
  assert.equal(hello.width, 576);
  assert.equal(hello.height, 1280);
  assert.equal(hello.settings.maxFps, 15);
  fake.send(fake.frame(false));
  fake.send(fake.frame(false));
  assert.deepEqual(await replay, ["session", "config", "key", "delta", "delta"]);
  const status = JSON.parse((await tool.handler({ action: "status" })).content[0].text);
  assert.equal(status.casts.length, 1);
  assert.equal(status.casts[0].viewers, 1);
  assert.equal(status.casts[0].frames, 3);

  // A viewer joining late gets the config and the frames since the last key frame, not the stream from here on alone.
  const late = open(url);
  const lateFirst = packetsOf(late, 5);
  assert.deepEqual(await lateFirst, ["session", "config", "key", "delta", "delta"]);

  // The page's input: a tap, a key and text reach the control socket in order, in video pixels.
  // An emulator has no CodeDroid link, so no lease to ask about.
  late.send(JSON.stringify({ type: "touch", action: "down", x: 0.5, y: 0.25 }));
  late.send(JSON.stringify({ type: "touch", action: "up", x: 0.5, y: 0.25 }));
  late.send(JSON.stringify({ type: "key", key: "back" }));
  late.send(JSON.stringify({ type: "text", text: "hi" }));
  late.send("not json");
  late.send(JSON.stringify({ type: "key", key: "power" }));
  const expected = Buffer.concat([
    touchMessage({ action: 0, x: 288, y: 320, width: 576, height: 1280 }),
    touchMessage({ action: 1, x: 288, y: 320, width: 576, height: 1280 }),
    keyMessage(0, 4),
    keyMessage(1, 4),
    ...textMessages("hi"),
  ]);
  for (let i = 0; i < 50 && fake.control.length < expected.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(fake.control, expected, "a tap, Back and the text, and nothing for what was malformed");
  // A page whose decoder failed asks to start over: it gets what a new viewer gets, from what the
  // hub keeps, and the phone is not bothered.
  const replayed = packetsOf(late, 5);
  late.send(JSON.stringify({ type: "sync" }));
  assert.deepEqual(await replayed, ["session", "config", "key", "delta", "delta"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(fake.control, expected, "no reset while the hub has the group since the key frame");
  // With nothing kept (a new session, its key frame not here yet), scrcpy-server resets the capture,
  // once however often it is asked.
  fake.send(sessionPacket({ width: 576, height: 1280 }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  late.send(JSON.stringify({ type: "sync" }));
  late.send(JSON.stringify({ type: "sync" }));
  const reset = Buffer.concat([expected, resetVideoMessage()]);
  for (let i = 0; i < 50 && fake.control.length < reset.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(fake.control, reset, "one reset (type 17, no payload) for two asks in a row");
  fake.send(Buffer.concat([framePacket({ config: true, keyFrame: false, pts: 0, data: CONFIG }), fake.frame(true)]));
  // A new key frame starts the group over: the next late viewer gets only it.
  fake.send(fake.frame(true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const latest = open(url);
  assert.deepEqual(await packetsOf(latest, 3), ["session", "config", "key"]);
  // A wrong origin or token gets no socket.
  const refused = new WebSocket(`${url.replace("http", "ws")}ws`, { origin: "https://evil.example" });
  await assert.rejects(new Promise((resolve, reject) => refused.on("open", resolve).on("error", reject)), /403/);
  const unknown = new WebSocket(`ws://127.0.0.1:${port}/cast/${"0".repeat(32)}/ws`, { origin: `http://127.0.0.1:${port}` });
  await assert.rejects(new Promise((resolve, reject) => unknown.on("open", resolve).on("error", reject)), /404/);

  // Stop: the viewers are told, the process is killed, the forward removed.
  const ending = Promise.all([first, late, latest].map(closed));
  assert.equal((await tool.handler({ action: "stop", device: "emulator-5554" })).content[0].text, "Stopped the screencast.");
  for (const end of await ending) assert.deepEqual(end, { code: 1001, reason: "the screencast ended" });
  assert.ok(children[0].killed);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(adbCalls.some((c) => c.serial === "emulator-5554" && c.args[0] === "forward" && c.args[1] === "--remove"), "the forward is removed");
  assert.equal((await tool.handler({ action: "status" })).content[0].text, "No screencast is running.");

  // A cast nobody watches stops by itself; a server that dies ends its cast.
  const idle = await tool.handler({ device: "R5CT1" });
  assert.equal(idle.isError, undefined, idle.content[0].text);
  assert.equal(children.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.ok(children[1].killed, "stopped when nobody watched");
  assert.equal(hub.status().length, 0);
  // A server that dies on a phone still on adb starts again, under the same page.
  const dying = await tool.handler({ device: "R5CT1" });
  assert.equal(dying.isError, undefined, dying.content[0].text);
  const dyingUrl = /https?:\/\/\S+/.exec(dying.content[0].text)[0];
  const watcher = open(dyingUrl);
  const watcherSaid = [];
  watcher.on("message", (data, isBinary) => isBinary || watcherSaid.push(JSON.parse(data)));
  await waitFor(() => watcherSaid.length, "the hello");
  children[2].stderr.emit("data", "[server] ERROR: Could not capture\n");
  children[2].emit("exit", 1);
  await waitFor(() => watcherSaid.some((m) => m.type === "reconnecting"), "the page told");
  assert.equal(watcherSaid.find((m) => m.type === "reconnecting").message, "scrcpy-server on R5CT1 exited (1). Starting it again.");
  await waitFor(() => watcherSaid.filter((m) => m.type === "hello").length === 2, "the new stream");
  assert.equal(children.length, 4, "a new scrcpy-server");
  assert.deepEqual(watcherSaid.at(-1), { type: "notice", message: "Reconnected: video over adb (R5CT1)." });
  assert.equal(hub.status().length, 1);
  assert.equal(hub.status()[0].url, dyingUrl, "the same page");
  // Unplugged with no other way to it: the page waits, and the stream continues when it is back.
  const saidBefore = watcherSaid.length;
  samsungLine = "";
  servers.get("R5CT1").close();
  await waitFor(() => watcherSaid.slice(saidBefore).some((m) => m.type === "reconnecting"), "the page told");
  assert.equal(watcherSaid.slice(saidBefore).find((m) => m.type === "reconnecting").message, "The phone left adb (unplugged, or Wireless debugging dropped). Connect it again and the stream continues here.");
  assert.equal(hub.status()[0].state, "reconnecting");
  samsungLine = SAMSUNG;
  await waitFor(() => watcherSaid.filter((m) => m.type === "hello").length === 3, "the stream back");
  assert.equal(hub.status()[0].state, undefined);
  // Gone for longer than the window: the cast ends, saying why.
  const gone = closed(watcher);
  samsungLine = "";
  servers.get("R5CT1").close();
  assert.equal((await gone).code, 1001);
  assert.deepEqual(watcherSaid.at(-1), { type: "ended", reason: "The stream from R5CT1 ended. Samsung SM-S921U (dev-s24) did not come back on this computer's adb." });
  assert.equal(hub.status().length, 0);
  samsungLine = SAMSUNG;

  // Over adb the phone's lease still decides: another computer's agent holds the Samsung.
  const leased = await tool.handler({ device: "samsung" });
  assert.equal(leased.isError, undefined, leased.content[0].text);
  const leasedServer = servers.get("R5CT1");
  const leasedViewer = open(/https?:\/\/\S+/.exec(leased.content[0].text)[0]);
  await new Promise((resolve) => leasedViewer.once("open", resolve));
  const noticeOf = (ws) =>
    new Promise((resolve) => {
      const listen = (data, isBinary) => {
        if (isBinary) return;
        const message = JSON.parse(data);
        if (message.type !== "notice") return;
        ws.off("message", listen);
        resolve(message.message);
      };
      ws.on("message", listen);
    });
  samsungInfo = { status: "in_use", task_running: null, lease: { holder: "Codex on laptop-2", yours: false, same_computer: false, purpose: "checkout test", frees_in_s: 240 } };
  const refusedNotice = noticeOf(leasedViewer);
  leasedViewer.send(JSON.stringify({ type: "touch", action: "down", x: 0.1, y: 0.1 }));
  leasedViewer.send(JSON.stringify({ type: "touch", action: "move", x: 0.2, y: 0.2 }));
  leasedViewer.send(JSON.stringify({ type: "touch", action: "up", x: 0.2, y: 0.2 }));
  assert.equal(await refusedNotice, 'Codex on laptop-2 is using this phone for "checkout test"; it is free in 240 s at most.');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(leasedServer.control.length, 0, "nothing of the refused gesture reaches the phone");
  assert.deepEqual(deviceInfoCalls, ["device_info"], "asked once for the whole gesture");
  // This computer's own agent holding it does not stop the person at this computer.
  samsungInfo = { status: "in_use", task_running: null, lease: { holder: "Claude Code on this laptop", yours: false, same_computer: true, frees_in_s: 200 } };
  await new Promise((resolve) => setTimeout(resolve, 2_050));
  leasedViewer.send(JSON.stringify({ type: "key", key: "home" }));
  for (let i = 0; i < 50 && leasedServer.control.length < 28; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(leasedServer.control, Buffer.concat([keyMessage(0, 3), keyMessage(1, 3)]));
  await tool.handler({ action: "stop", device: "samsung" });

  // Two starts at once for one phone: one server, one cast, the same URL.
  const before = children.length;
  const [one, two] = await Promise.all([tool.handler({ device: "R5CT1" }), tool.handler({ device: "R5CT1" })]);
  assert.equal(one.isError, undefined, one.content[0].text);
  assert.match(one.content[0].text, /^Streaming /);
  assert.match(two.content[0].text, /^Already streaming .*576x1280/);
  assert.equal(/https?:\/\/\S+/.exec(two.content[0].text)[0], /https?:\/\/\S+/.exec(one.content[0].text)[0]);
  assert.equal(children.length, before + 1, "one scrcpy-server");
  await tool.handler({ action: "stop" });

  // An ended cast: its page still opens, on why it ended, and its Restart starts the phone's cast again.
  const endedUrl = /https?:\/\/\S+/.exec((await tool.handler({ device: "emulator-5554" })).content[0].text)[0];
  const livePage = await (await fetch(endedUrl)).text();
  assert.match(livePage, /id="ended" hidden/);
  assert.match(livePage, /Restart screencast/);
  await tool.handler({ action: "stop", device: "emulator-5554" });
  const endedPage = await fetch(endedUrl);
  assert.equal(endedPage.status, 200, "the page outlives its cast");
  const endedHtml = await endedPage.text();
  assert.match(endedHtml, /const initialEnded = "stopped";/);
  assert.match(endedHtml, /showEnded\(initialEnded\)/);
  const restartAt = (url, init = { method: "POST" }) => fetch(`${url}restart`, init);
  const restarted = await restartAt(endedUrl);
  assert.equal(restarted.status, 200);
  const { url: newUrl, label: newLabel } = await restarted.json();
  assert.match(newUrl, /\/cast\/[0-9a-f]{32}\/$/);
  assert.notEqual(newUrl, endedUrl);
  assert.equal(newLabel, "sdk_gphone64_arm64");
  assert.equal(hub.status().length, 1);
  assert.equal(hub.status()[0].settings.maxFps, 30, "the ended cast's settings");
  assert.equal((await fetch(newUrl)).status, 200);
  assert.equal((await (await restartAt(endedUrl)).json()).url, newUrl, "a second page of the ended cast joins the new one");
  assert.equal((await (await restartAt(newUrl)).json()).url, newUrl, "a running cast restarts as itself");
  assert.equal(hub.status().length, 1);
  assert.equal((await restartAt(`http://127.0.0.1:${port}/cast/${"0".repeat(32)}/`)).status, 404);
  assert.equal((await restartAt(endedUrl, { method: "GET" })).status, 405);
  assert.equal((await restartAt(endedUrl, { method: "POST", headers: { origin: "http://evil.example" } })).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/cast/${"0".repeat(32)}/`)).status, 404, "a token never given out");
  await tool.handler({ action: "stop" });
  // Unplugged: Restart says to connect it; back over Wireless debugging under a new serial, Restart finds it by its model.
  emulatorLine = "";
  const unplugged = await restartAt(newUrl);
  assert.equal(unplugged.status, 502);
  assert.equal((await unplugged.json()).error, "sdk_gphone64_arm64 (emulator-5554) is not on this computer's adb. Connect it over USB or Wireless debugging, then try again.");
  emulatorLine = EMULATOR.replace("emulator-5554", "192.168.1.20:5555");
  const wireless = await restartAt(newUrl);
  assert.equal(wireless.status, 200);
  assert.equal(hub.status()[0].serial, "192.168.1.20:5555");
  emulatorLine = EMULATOR;
  await tool.handler({ action: "stop" });

  // adb failing before the server runs: the reply says so, and no rejection is left unhandled.
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  const unpushable = new ScreencastHub({
    phones,
    adb: async (args, opts) => {
      if (args[0] === "push") throw new Error("device offline");
      return adb(args, opts);
    },
    spawnShell,
    serverJar: async () => "/fake/scrcpy-server",
  });
  unpushable.baseUrl = hub.baseUrl;
  const offline = await createScreencastTool(unpushable).handler({ device: "emulator-5554" });
  assert.equal(offline.isError, true);
  assert.match(offline.content[0].text, /device offline/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
  await unpushable.close();

  // A server that never answers: the reply says so, with what it said.
  const silent = new ScreencastHub({
    phones,
    adb: async (args, opts) => {
      if (args[0] !== "forward") return adb(args, opts);
      const nobody = new FakeServer();
      allServers.push(nobody);
      return `${(await nobody.listen()) + 1}\n`;
    },
    spawnShell: (serial, command) => {
      const child = spawnShell(serial, command);
      setTimeout(() => {
        child.stderr.emit("data", "[server] ERROR: Exception on thread\n");
        child.emit("exit", 1);
      }, 30);
      return child;
    },
    serverJar: async () => "/fake/scrcpy-server",
  });
  silent.baseUrl = hub.baseUrl;
  const failed = await createScreencastTool(silent).handler({ device: "emulator-5554" });
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /scrcpy-server on emulator-5554 exited \(1\)\.\nscrcpy-server said:\n\[server\] ERROR: Exception on thread/);
  await silent.close();

  await relayCasts();
  await switchingCasts();
  console.log("screencast.test.mjs: ALL PASS");
} finally {
  await hub.close();
  for (const fake of allServers) await fake.close();
  await new Promise((resolve) => server.close(resolve));
}

// ---------------------------------------------------------------- a phone off adb, through CodeDroid

/**
 * CodeDroid's side of a cast's own link: the hidden cast tools, the frames as notifications, the
 * acknowledgements kept. [tools] false: a CodeDroid from before casts. Home takes [slowMs] to
 * answer; with [muted] set, nothing it sends arrives (a dead link).
 */
function fakeCodeDroid({ tools = true } = {}) {
  const phone = { calls: [], acks: [], server: null, slowMs: 0, muted: false };
  const server = new Server({ name: "codedroid", version: "test" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    phone.calls.push({ name, args });
    const answer = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
    if (!tools) return { ...answer({ error: "bad_args", message: `No tool named ${name}`, hint: "Call one from tools/list." }), isError: true };
    if (name === "cast_start") {
      // The first frame can beat the answer.
      setTimeout(() => phone.say({ seq: 1, type: "session", mode: "frames", width: 540, height: 1200 }), 0);
      setTimeout(() => phone.say({ seq: 2, type: "jpeg", data: JPEG.toString("base64") }), 5);
      return answer({ cast: "c1", mode: "frames", video: "needs_consent", width: 540, height: 1200 });
    }
    if (name === "cast_input" && args.type === "key" && args.key === "recents") {
      return { ...answer({ error: "locked", message: "The device is locked.", hint: "Ask the user to unlock the device." }), isError: true };
    }
    if (name === "cast_video") return answer({ video: "asking" });
    if (name === "cast_input" && args.type === "key" && args.key === "home") await new Promise((resolve) => setTimeout(resolve, phone.slowMs));
    return answer({});
  });
  server.fallbackNotificationHandler = async (notification) => {
    if (notification.method === "notifications/codedroid/cast_ack") phone.acks.push(notification.params);
  };
  phone.server = server;
  phone.say = (params) => server.notification({ method: "notifications/codedroid/cast", params: { cast: "c1", ...params } }).catch(() => {});
  phone.open = async () => {
    const [bridgeSide, phoneSide] = InMemoryTransport.createLinkedPair();
    const send = phoneSide.send.bind(phoneSide);
    phoneSide.send = async (message, options) => (phone.muted ? undefined : send(message, options));
    await server.connect(phoneSide);
    phone.closed = new Promise((resolve) => (phoneSide.onclose = resolve));
    return bridgeSide;
  };
  return phone;
}

async function waitFor(check, what) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function relayCasts() {
  // A scroll becomes a swipe against it, kept on the picture; a long drag is thinned, ends kept.
  assert.deepEqual(scrollGesture({ x: 0.5, y: 0.9, dx: 0, dy: 0.3 }), [[0.5, 0.9, 0], [0.5, 0.6, 250]]);
  assert.deepEqual(scrollGesture({ x: 0.5, y: 0.1, dx: 0, dy: 0.3 }), [[0.5, 0.32, 0], [0.5, 0.02, 250]], "room for the whole swipe");
  const long = Array.from({ length: 450 }, (_, i) => [i / 450, 0.5, i]);
  const thin = thinPoints(long);
  assert.equal(thin.length, 200);
  assert.deepEqual([thin[0], thin[199]], [long[0], long[449]]);

  let phone = fakeCodeDroid();
  const timing = { staleInputMs: 300, quietMs: 150, pingTimeoutMs: 150, checkMs: 50 };
  const relayHub = new ScreencastHub({ phones, adb: null, openPhone: () => phone.open(), idleMs: 60_000, relayTiming: timing, recovery: FAST });
  relayHub.baseUrl = hub.baseUrl;
  const relayTool = createScreencastTool(relayHub);
  // The hub serves its own pages: route this one's through the test server too.
  const serve = server.listeners("request")[0];
  const upgrade = server.listeners("upgrade")[0];
  server.removeAllListeners("request").removeAllListeners("upgrade");
  server.on("request", (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (!relayHub.handleRequest(req, res, url)) serve(req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    if (!relayHub.handleUpgrade(req, socket, head)) upgrade(req, socket, head);
  });
  try {
    // Without adb the phone goes through CodeDroid: screenshots, as it cannot capture video unasked.
    const started = await relayTool.handler({ device: "pixel" });
    assert.equal(started.isError, undefined, started.content[0].text);
    assert.match(started.content[0].text, /^Streaming Pixel 9 \(dev-pixel\) \(Pixel 9, 540x1200, screenshots, about 3 fps, through CodeDroid\) at\nhttp\S+\nFor video, press Video on the page and tap Start on the phone/);
    assert.deepEqual(phone.calls[0], { name: "cast_start", args: { mode: "auto", max_size: 1280, max_fps: 15, bit_rate: 2_000_000, quality: 70 } });
    await waitFor(() => phone.acks.some((a) => a.seq === 2), "the frames acknowledged");
    assert.deepEqual(phone.acks.at(-1), { cast: "c1", seq: 2 });

    // A viewer: the mode, the size and the last picture, asking the phone for a fresh one.
    const url = /https?:\/\/\S+/.exec(started.content[0].text)[0];
    const viewer = open(url);
    const said = [];
    const binary = [];
    viewer.on("message", (data, isBinary) => (isBinary ? binary.push(Buffer.from(data)) : said.push(JSON.parse(data))));
    await waitFor(() => binary.length === 2, "the replay");
    assert.equal(said[0].type, "hello");
    assert.equal(said[0].source, "phone");
    assert.deepEqual(said[1], { type: "mode", mode: "jpeg" });
    assert.equal(kind(binary[0]), "session");
    assert.deepEqual(binary[1], JPEG);
    await waitFor(() => phone.calls.some((c) => c.name === "cast_sync"), "a refresh for the new viewer");

    // Input: a drag goes as one gesture when it lifts; keys and text as they are; a refusal is said.
    viewer.send(JSON.stringify({ type: "touch", action: "down", x: 0.5, y: 0.8 }));
    viewer.send(JSON.stringify({ type: "touch", action: "move", x: 0.5, y: 0.6 }));
    viewer.send(JSON.stringify({ type: "touch", action: "move", x: 0.5, y: 0.6001 }));
    viewer.send(JSON.stringify({ type: "touch", action: "up", x: 0.5, y: 0.4 }));
    viewer.send(JSON.stringify({ type: "text", text: "hello" }));
    viewer.send(JSON.stringify({ type: "key", key: "recents" }));
    await waitFor(() => said.some((m) => m.type === "notice"), "the refusal");
    const inputs = phone.calls.filter((c) => c.name === "cast_input").map((c) => c.args);
    assert.equal(inputs[0].type, "gesture");
    assert.deepEqual(inputs[0].points.map(([x, y]) => [x, y]), [[0.5, 0.8], [0.5, 0.6], [0.5, 0.4]], "the tiny move is skipped");
    assert.ok(inputs[0].points.every(([, , t], i, all) => i === 0 || t >= all[i - 1][2]), "times only grow");
    assert.deepEqual(inputs.slice(1), [{ type: "text", text: "hello" }, { type: "key", key: "recents" }]);
    assert.equal(said.find((m) => m.type === "notice").message, "The device is locked. Ask the user to unlock the device.");

    // Input that waited behind a slow answer past staleInputMs is dropped and said once; later input goes.
    phone.slowMs = 500;
    const inputsBefore = phone.calls.filter((c) => c.name === "cast_input").length;
    const noticesBefore = said.filter((m) => m.type === "notice").length;
    viewer.send(JSON.stringify({ type: "key", key: "home" }));
    viewer.send(JSON.stringify({ type: "key", key: "back" }));
    viewer.send(JSON.stringify({ type: "touch", action: "down", x: 0.5, y: 0.5 }));
    viewer.send(JSON.stringify({ type: "touch", action: "up", x: 0.5, y: 0.5 }));
    await waitFor(() => said.filter((m) => m.type === "notice").length > noticesBefore, "the dropped input said");
    assert.match(said.filter((m) => m.type === "notice").at(-1).message, /^Dropped input that waited too long: Pixel 9 \(dev-pixel\) answers slowly\.$/);
    phone.slowMs = 0;
    viewer.send(JSON.stringify({ type: "key", key: "enter" }));
    await waitFor(() => phone.calls.some((c) => c.name === "cast_input" && c.args.key === "enter"), "input after the slow one");
    assert.deepEqual(
      phone.calls.filter((c) => c.name === "cast_input").slice(inputsBefore).map((c) => c.args),
      [{ type: "key", key: "home" }, { type: "key", key: "enter" }],
      "Back and the tap waited too long: dropped, not replayed late",
    );
    assert.equal(said.filter((m) => m.type === "notice").length, noticesBefore + 1, "said once for both");

    // A quiet link that answers its pings stays up.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(relayHub.status().length, 1, "quiet but alive");

    // Video: asked on the phone; once accepted the phone switches, and the page follows.
    const noticesThen = said.filter((m) => m.type === "notice").length;
    viewer.send(JSON.stringify({ type: "video" }));
    await waitFor(() => said.filter((m) => m.type === "notice").length === noticesThen + 1, "the video notice");
    assert.match(said.filter((m) => m.type === "notice").at(-1).message, /tap Start there/);
    phone.say({ seq: 3, type: "session", mode: "video", width: 576, height: 1280 });
    phone.say({ seq: 4, type: "video", config: true, key: false, pts: 0, data: CONFIG.toString("base64") });
    phone.say({ seq: 5, type: "video", config: false, key: true, pts: 66_000, data: KEY.toString("base64") });
    phone.say({ seq: 6, type: "status", message: "The screen shows a secure window" });
    await waitFor(() => binary.length === 5, "the video");
    assert.deepEqual(said.find((m) => m.type === "mode" && m.mode === "h264"), { type: "mode", mode: "h264" });
    assert.deepEqual(binary.slice(2).map(kind), ["session", "config", "key"]);
    await waitFor(() => said.some((m) => m.message === "The screen shows a secure window"), "the status");
    await waitFor(() => phone.acks.at(-1).seq === 6, "every frame acknowledged");

    // A page that cannot decode asks to start over: what the hub keeps since the key frame, no call to the phone.
    const syncs = () => phone.calls.filter((c) => c.name === "cast_sync").length;
    const syncsBefore = syncs();
    viewer.send(JSON.stringify({ type: "sync" }));
    await waitFor(() => binary.length === 8, "the replay");
    assert.deepEqual(binary.slice(5).map(kind), ["session", "config", "key"]);
    assert.deepEqual(said.at(-1), { type: "mode", mode: "h264" });
    // With nothing kept (a new session, before its key frame), the phone is asked: once for asks in a row.
    phone.say({ seq: 7, type: "session", mode: "video", width: 1280, height: 576 });
    await waitFor(() => binary.length === 9, "the new session");
    viewer.send(JSON.stringify({ type: "sync" }));
    viewer.send(JSON.stringify({ type: "sync" }));
    await waitFor(() => syncs() === syncsBefore + 1, "the key frame asked for");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(syncs(), syncsBefore + 1, "asks in a row make one");
    const running = relayHub.status()[0];
    assert.equal(running.source, "phone");
    assert.equal(running.mode, "h264");
    assert.equal(running.video, "ready");

    // The phone ends it (Stop there): the page is told, the link closes.
    const ended = closed(viewer);
    phone.say({ type: "ended", reason: "Stopped on the phone." });
    assert.equal((await ended).code, 1001);
    assert.deepEqual(said.at(-1), { type: "ended", reason: "Stopped on the phone." }, "the page is told why before the socket closes");
    await phone.closed;
    assert.equal(relayHub.status().length, 0);

    // A link that stops answering (half-open, the phone gone): the page waits while a new link opens.
    phone = fakeCodeDroid();
    const quiet = await relayTool.handler({ device: "pixel" });
    assert.equal(quiet.isError, undefined, quiet.content[0].text);
    const quietViewer = open(/https?:\/\/\S+/.exec(quiet.content[0].text)[0]);
    const quietSaid = [];
    quietViewer.on("message", (data, isBinary) => isBinary || quietSaid.push(JSON.parse(data)));
    await new Promise((resolve) => quietViewer.on("open", resolve));
    const mutedPhone = phone;
    mutedPhone.muted = true;
    await waitFor(() => quietSaid.some((m) => m.type === "reconnecting"), "the page told");
    assert.equal(quietSaid.find((m) => m.type === "reconnecting").message, "Pixel 9 (dev-pixel) stopped answering. Reconnecting.");
    phone = fakeCodeDroid();
    await waitFor(() => quietSaid.filter((m) => m.type === "hello").length === 2, "the new link");
    assert.deepEqual(quietSaid.at(-1), { type: "notice", message: "Reconnected: screenshots through CodeDroid, about 3 a second." });
    await mutedPhone.closed;
    // Lost again, and the phone's CodeDroid now refuses: the cast ends after the window, saying why.
    const gone = closed(quietViewer);
    phone.muted = true;
    phone = fakeCodeDroid({ tools: false });
    assert.deepEqual(await gone, { code: 1001, reason: "the screencast ended" });
    assert.match(quietSaid.at(-1).reason, /^Pixel 9 \(dev-pixel\) stopped answering\. CodeDroid on Pixel 9 \(dev-pixel\) \(test\) is older than screencasts through CodeDroid/);
    assert.equal(relayHub.status().length, 0);

    // A CodeDroid from before casts: told to update, or to use adb.
    phone = fakeCodeDroid({ tools: false });
    const old = await relayTool.handler({ device: "pixel" });
    assert.equal(old.isError, true);
    assert.match(old.content[0].text, /CodeDroid on Pixel 9 \(dev-pixel\) \(test\) is older than screencasts through CodeDroid, which need 0\.1\.1420 or later: open CodeDroid on the phone and install its update .*, or connect the phone to this computer's adb/);
    assert.equal(relayHub.status().length, 0);

    // Stopping from this side stops the phone's cast and closes its link.
    phone = fakeCodeDroid();
    const again = await relayTool.handler({ device: "pixel" });
    assert.equal(again.isError, undefined, again.content[0].text);
    await relayTool.handler({ action: "stop", device: "pixel" });
    await phone.closed;
    assert.ok(phone.calls.some((c) => c.name === "cast_stop"));

    // Stopped while its link opens: the link still closes, and the start says why.
    phone = fakeCodeDroid();
    let letOpen;
    const gate = new Promise((resolve) => (letOpen = resolve));
    const openNow = phone.open;
    phone.open = async () => {
      await gate;
      return openNow();
    };
    const starting = relayTool.handler({ device: "pixel" });
    await waitFor(() => relayHub.status().length === 1, "the cast starting");
    assert.equal((await relayTool.handler({ action: "stop", device: "pixel" })).content[0].text, "Stopped the screencast.");
    letOpen();
    const stoppedEarly = await starting;
    assert.equal(stoppedEarly.isError, true);
    assert.match(stoppedEarly.content[0].text, /stopped while it started/);
    await phone.closed;
    assert.ok(!phone.calls.some((c) => c.name === "cast_start"), "no cast started on the phone");
  } finally {
    await relayHub.close();
  }
}

// ---------------------------------------------------------------- one cast, moving between adb and CodeDroid

async function switchingCasts() {
  let phone = fakeCodeDroid();
  const timing = { staleInputMs: 300, quietMs: 150, pingTimeoutMs: 150, checkMs: 50 };
  const logged = [];
  const switchHub = new ScreencastHub({
    phones,
    adb,
    spawnShell,
    serverJar: async () => "/fake/scrcpy-server",
    openPhone: () => phone.open(),
    idleMs: 60_000,
    relayTiming: timing,
    recovery: FAST,
    log: (line) => logged.push(line),
  });
  switchHub.baseUrl = hub.baseUrl;
  const switchTool = createScreencastTool(switchHub);
  const serve = server.listeners("request")[0];
  const upgrade = server.listeners("upgrade")[0];
  server.removeAllListeners("request").removeAllListeners("upgrade");
  server.on("request", (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (!switchHub.handleRequest(req, res, url)) serve(req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    if (!switchHub.handleUpgrade(req, socket, head)) upgrade(req, socket, head);
  });
  try {
    // On adb: scrcpy's video. The cast is the phone's, whichever way it is reached.
    const started = await switchTool.handler({ device: "samsung" });
    assert.equal(started.isError, undefined, started.content[0].text);
    assert.match(started.content[0].text, /h264 up to 30 fps over adb/);
    const url = /https?:\/\/\S+/.exec(started.content[0].text)[0];
    assert.match((await switchTool.handler({ device: "R5CT1" })).content[0].text, /^Already streaming/, "by its serial too: one cast");
    const viewer = open(url);
    const said = [];
    viewer.on("message", (data, isBinary) => isBinary || said.push(JSON.parse(data)));
    await waitFor(() => said.length, "the hello");
    assert.equal(said[0].source, "adb");

    // Unplugged: the same page goes on through CodeDroid, no button.
    samsungLine = "";
    servers.get("R5CT1").close();
    await waitFor(() => said.some((m) => m.type === "reconnecting"), "the page told");
    assert.equal(said.find((m) => m.type === "reconnecting").message, "The phone left adb (unplugged, or Wireless debugging dropped). Continuing through CodeDroid.");
    await waitFor(() => said.filter((m) => m.type === "hello").length === 2, "the stream through CodeDroid");
    assert.equal(said.filter((m) => m.type === "hello")[1].source, "phone");
    assert.deepEqual(said.at(-1), { type: "notice", message: "Switched: screenshots through CodeDroid, about 3 a second." });
    assert.equal(switchHub.status().length, 1);
    assert.equal(switchHub.status()[0].source, "phone");
    assert.equal(switchHub.status()[0].url, url, "the same page");
    assert.ok(phone.calls.some((c) => c.name === "cast_start"));
    // Input goes to the phone the new way.
    viewer.send(JSON.stringify({ type: "key", key: "back" }));
    await waitFor(() => phone.calls.some((c) => c.name === "cast_input" && c.args.key === "back"), "input through CodeDroid");

    // Plugged in again: back on adb's video once it runs, and the link through CodeDroid closes.
    const childrenBefore = children.length;
    samsungLine = SAMSUNG;
    await waitFor(() => said.filter((m) => m.type === "hello").length === 3, "back on adb");
    assert.equal(said.filter((m) => m.type === "hello")[2].source, "adb");
    assert.deepEqual(said.at(-1), { type: "notice", message: "Switched: video over adb (R5CT1)." });
    assert.equal(children.length, childrenBefore + 1);
    await phone.closed;
    assert.ok(phone.calls.some((c) => c.name === "cast_stop"), "the cast on the phone stopped");
    assert.equal(switchHub.status()[0].source, "adb");

    // scrcpy-server failing to start on a paired phone: the cast starts through CodeDroid instead.
    await switchTool.handler({ action: "stop" });
    phone = fakeCodeDroid();
    const failingSpawn = switchHub._spawnShell;
    switchHub._spawnShell = (serial, command) => {
      const child = failingSpawn(serial, command);
      setImmediate(() => child.emit("exit", 1));
      return child;
    };
    const fallback = await switchTool.handler({ device: "samsung" });
    switchHub._spawnShell = failingSpawn;
    assert.equal(fallback.isError, undefined, fallback.content[0].text);
    assert.match(fallback.content[0].text, /through CodeDroid/);
    assert.ok(logged.some((line) => /over adb failed \(scrcpy-server on R5CT1 exited \(1\)\.\): through CodeDroid instead/.test(line)), logged.join("\n"));
    // And moves to adb once scrcpy-server runs there.
    await waitFor(() => switchHub.status()[0]?.source === "adb", "adb after all");

    // Stop on the phone ends the cast, as the person there asked: no reconnecting.
    await switchTool.handler({ action: "stop" });
    samsungLine = "";
    phone = fakeCodeDroid();
    const relayed = await switchTool.handler({ device: "samsung" });
    assert.match(relayed.content[0].text, /through CodeDroid/);
    const stopViewer = open(/https?:\/\/\S+/.exec(relayed.content[0].text)[0]);
    const stopSaid = [];
    stopViewer.on("message", (data, isBinary) => isBinary || stopSaid.push(JSON.parse(data)));
    await waitFor(() => stopSaid.length, "the hello");
    const stopped = closed(stopViewer);
    phone.say({ type: "ended", reason: "Stopped on the phone" });
    await stopped;
    assert.ok(!stopSaid.some((m) => m.type === "reconnecting"));
    assert.deepEqual(stopSaid.at(-1), { type: "ended", reason: "Stopped on the phone" });
    assert.equal(switchHub.status().length, 0);

    // Unplugged with a CodeDroid too old to cast: the page says so at once, not "continuing" until the window ends.
    await switchTool.handler({ action: "stop" });
    samsungLine = SAMSUNG;
    phone = fakeCodeDroid({ tools: false });
    const oldApp = await switchTool.handler({ device: "samsung" });
    const oldViewer = open(/https?:\/\/\S+/.exec(oldApp.content[0].text)[0]);
    const oldSaid = [];
    oldViewer.on("message", (data, isBinary) => isBinary || oldSaid.push(JSON.parse(data)));
    await waitFor(() => oldSaid.length, "the hello");
    const oldGone = closed(oldViewer);
    samsungLine = "";
    servers.get("R5CT1").close();
    await waitFor(() => oldSaid.filter((m) => m.type === "reconnecting").length === 2, "the refusal said");
    assert.match(oldSaid.filter((m) => m.type === "reconnecting")[1].message, /^The phone left adb\. CodeDroid on Samsung SM-S921U \(dev-s24\) \(test\) is older than screencasts through CodeDroid, .* The stream continues here once it is on adb again\.$/);
    await oldGone;
    assert.match(oldSaid.at(-1).reason, /^The stream from R5CT1 ended\. CodeDroid on Samsung SM-S921U \(dev-s24\) \(test\) is older than screencasts/);

    // Stopped by its serial while off adb (Ctrl+C in the command that started it): it still stops.
    samsungLine = SAMSUNG;
    phone = fakeCodeDroid();
    const bySerial = await switchTool.handler({ device: "R5CT1" });
    assert.equal(bySerial.isError, undefined, bySerial.content[0].text);
    samsungLine = "";
    servers.get("R5CT1").close();
    await waitFor(() => switchHub.status()[0]?.source === "phone", "through CodeDroid");
    assert.equal((await switchTool.handler({ action: "stop", device: "R5CT1" })).content[0].text, "Stopped the screencast.");
    assert.equal(switchHub.status().length, 0);
  } finally {
    samsungLine = SAMSUNG;
    await switchHub.close();
  }
}
