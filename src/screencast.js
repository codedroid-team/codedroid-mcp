/**
 * screencast — a live view of a phone's screen, served by the daemon on loopback, from which the
 * person watching can also drive the phone.
 *
 * A phone on this computer's adb (USB, Wireless debugging, an emulator): the daemon pushes
 * scrcpy-server (Apache-2.0, pinned in scrcpy-stream.js) to it, runs it with app_process capturing
 * the display into a hardware H.264 encoder, forwards a port to its socket and relays the packets
 * as they are to a page's WebSocket; the page decodes them with WebCodecs. The page's taps, drags,
 * scrolls, keys and text go to the server's control socket, once the phone's lease allows them.
 *
 * Any other paired phone: CodeDroid sends the frames itself over a link of the cast's own
 * (relay-cast.js), as video when it may capture the screen without asking, else as screenshots.
 *
 *   ScrcpySource   one server on one phone: start, the packets, input, stop (cast-source.js has
 *                  what a viewer joining late needs).
 *   ScreencastHub  one cast per phone, their viewers, the page and its WebSocket under
 *                  /cast/<token>/ on the daemon's HTTP server, the tool. A cast outlives its
 *                  source: a lost stream is reached again (adb, else CodeDroid) under the same
 *                  page, and a cast through CodeDroid moves to adb when the phone is back on it.
 *
 * Secure windows are black (shell cannot mirror them since Android 12), as in take_screenshot.
 */
import { execFile, spawn } from "child_process";
import { createHash, randomBytes } from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { promisify } from "util";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";
import { adbLocations, modelMatches } from "./adb-tool.js";
import { CastSource } from "./cast-source.js";
import { describeHost, deviceKey, findHost } from "./host.js";
import { adbRunner } from "./phone-setup.js";
import { DEVICE_SCHEMA } from "./phones.js";
import { RelaySource } from "./relay-cast.js";
import { PhoneDeniedError } from "./relay-transport.js";
import {
  CODEC_H264,
  INJECT_TEXT_MAX_BYTES,
  KEYCODES,
  SCRCPY_SERVER_SHA256,
  SCRCPY_SERVER_URL,
  SCRCPY_VERSION,
  SERVER_DEVICE_PATH,
  ScrcpyStreamParser,
  TOUCH,
  clipboardMessage,
  keyMessage,
  resetVideoMessage,
  scrollMessage,
  serverCommand,
  socketName,
  textMessage,
  touchMessage,
} from "./scrcpy-stream.js";
import { VERSION } from "./version.js";

const execFileAsync = promisify(execFile);

/** Over adb: the display through a hardware encoder. Through CodeDroid: a phone's uplink, so less. */
export const DEFAULTS = {
  adb: { maxFps: 30, maxSize: 1280, bitRate: 4_000_000 },
  phone: { maxFps: 15, maxSize: 1280, bitRate: 2_000_000, quality: 70 },
};
const LIMITS = { maxFps: [1, 60], maxSize: [480, 2160] };
/** A cast nobody watches for this long stops: a page never opened, or closed. */
export const IDLE_MS = 2 * 60_000;
/**
 * A stream lost under its viewers: how long the hub tries to reach the phone again (adb, else
 * CodeDroid) and the waits between tries. A cast through CodeDroid looks for the phone on adb every
 * upgradeMs, and after a failed move there waits upgradeRetryMs.
 */
const RECOVERY = { windowMs: 60_000, delays: [1_000, 2_000, 3_000, 5_000], upgradeMs: 3_000, upgradeRetryMs: 30_000 };
/** Ended casts whose page can still say why and restart them; the oldest is forgotten past this. */
const ENDED_KEPT = 20;
/** How long start() waits for the server's first frame; the encoder takes a few seconds. */
const START_TIMEOUT_MS = 25_000;
/**
 * Some encoders (MediaTek's c2.mtk.avc.encoder) send nothing for a still screen, the first frame
 * included: until one comes, the capture is reset this often, which makes the encoder send one.
 */
const FIRST_FRAME_NUDGE_MS = 3_000;
const CONNECT_RETRY_MS = 100;
const ADB_TIMEOUT_MS = 15_000;
/** A viewer this far behind is skipped to the next key frame rather than fed stale frames. */
const VIEWER_BACKLOG_BYTES = 4 * 1024 * 1024;
/** Key frames asked for a cast's viewers (one behind, a decoder that failed) come at most this often. */
const KEY_FRAME_ASK_MS = 3_000;
const SERVER_LOG_LINES = 20;
/** How long the phone's word on whether this computer may act holds, for the page's input over adb. */
const LEASE_CHECK_MS = 2_000;
const LEASE_CHECK_TIMEOUT_MS = 3_000;
/** Biggest page message read: a paste of text. */
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 1_000;
const KEYS = new Set(["back", "home", "recents", "enter", "backspace"]);
/** One picture's height scrolled is this many wheel notches on the phone. */
const NOTCHES_PER_PICTURE = 10;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const failure = (message) => ({ ...text(message), isError: true });
const unit = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

/** The pinned scrcpy-server on this computer: ~/.codedroid/scrcpy-server-v<version>, downloaded once and checked by hash. */
export async function ensureScrcpyServer({ home = os.homedir(), env = process.env, download = fetch } = {}) {
  if (env.CODEDROID_SCRCPY_SERVER) return env.CODEDROID_SCRCPY_SERVER;
  const file = path.join(home, ".codedroid", `scrcpy-server-v${SCRCPY_VERSION}`);
  try {
    if (sha256(fs.readFileSync(file)) === SCRCPY_SERVER_SHA256) return file;
  } catch (e) {
    // Not there yet.
  }
  let response;
  try {
    response = await download(SCRCPY_SERVER_URL);
  } catch (e) {
    throw new Error(`Could not download scrcpy-server ${SCRCPY_VERSION} from ${SCRCPY_SERVER_URL}: ${e.message}. Put the file at ${file}, or name one with CODEDROID_SCRCPY_SERVER.`);
  }
  if (!response.ok) throw new Error(`Could not download scrcpy-server ${SCRCPY_VERSION} from ${SCRCPY_SERVER_URL} (HTTP ${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const got = sha256(bytes);
  if (got !== SCRCPY_SERVER_SHA256) throw new Error(`The scrcpy-server download does not match the pinned hash (got ${got}); not using it.`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, bytes, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return file;
}

/** The first adb binary (adb-tool.js adbLocations) that runs; `adb` on PATH first. */
export async function findAdb(env = process.env, run = execFileAsync) {
  for (const file of adbLocations(env)) {
    try {
      await run(file, ["version"], { timeout: 5_000 });
      return file;
    } catch (e) {
      // Try the next.
    }
  }
  throw new Error("adb is not on this computer. Install Android platform-tools, or set ADB to its path.");
}

/** adb's `devices -l` as {serial, state, model}: columns parted by spaces, unlike the plain listing's tab. */
export function parseDevicesLong(output) {
  return [...String(output).matchAll(/^([^\s*]\S*)[ \t]+(\S+)([^\r\n]*)$/gm)]
    .filter((m) => m[1] !== "List")
    .map((m) => ({ serial: m[1], state: m[2], model: /\bmodel:(\S+)/.exec(m[3])?.[1] ?? null }));
}

/** [text] as scrcpy control messages: typed through the key map when it is printable ASCII, else pasted. */
export function textMessages(value) {
  if (/^[\x20-\x7e]*$/.test(value)) {
    const messages = [];
    for (let i = 0; i < value.length; i += INJECT_TEXT_MAX_BYTES) messages.push(textMessage(value.slice(i, i + INJECT_TEXT_MAX_BYTES)));
    return messages;
  }
  return [clipboardMessage(value, true)];
}

/**
 * scrcpy-server on one phone, from push to stop, with its control socket for the page's input.
 *
 * @param {object} options
 * @param {string} options.serial
 * @param {string} options.jar  the server on this computer (ensureScrcpyServer)
 * @param {(args: string[], opts?: object) => Promise<string>} options.adb  push, forward (phone-setup.js adbRunner)
 * @param {(serial: string, command: string) => import("child_process").ChildProcess} options.spawnShell  `adb -s <serial> shell <command>`, kept running
 * @param {(port: number) => net.Socket} [options.connect]
 * @param {() => Promise<string | null>} [options.mayAct]  null when the page may act now, else why not
 * @param {(msg: string) => void} [options.log]
 */
export class ScrcpySource extends CastSource {
  constructor({ serial, jar, adb, spawnShell, connect = (port) => net.connect({ host: "127.0.0.1", port }), maxFps, maxSize, bitRate, mayAct = async () => null, log = () => {} }) {
    super({ settings: { maxFps, maxSize, bitRate }, log });
    this.serial = serial;
    this._jar = jar;
    this._adb = adb;
    this._spawnShell = spawnShell;
    this._connect = connect;
    this._mayAct = mayAct;
    this._scid = randomBytes(4).toString("hex").replace(/^[89a-f]/, "7");
    this._port = null;
    this._child = null;
    this._socket = null;
    this._control = null;
    this._parser = new ScrcpyStreamParser();
    this._serverLog = [];
    this._closeReason = null;
    this._inputs = Promise.resolve();
    /** The page's gesture under way was refused at its start: the rest of it is dropped. */
    this._refusedGesture = false;
  }

  /** Lines the server wrote, newest last: what went wrong when it did. */
  get serverLog() {
    return this._serverLog.join("\n");
  }

  /** Resolves once the first frame arrived, so the caller can tell the viewer what it will see. */
  async start() {
    const started = this._firstFramePromise();
    try {
      await this._adb(["push", this._jar, SERVER_DEVICE_PATH], { serial: this.serial, timeout: ADB_TIMEOUT_MS });
      const forwarded = await this._adb(["forward", "tcp:0", `localabstract:${socketName(this._scid)}`], { serial: this.serial, timeout: ADB_TIMEOUT_MS });
      const port = /^(\d+)\s*$/m.exec(forwarded)?.[1];
      if (!port) throw new Error(`adb could not forward a port to ${this.serial}: ${forwarded.trim() || "no answer"}`);
      this._port = Number(port);
      const child = this._spawnShell(this.serial, serverCommand({ scid: this._scid, ...this.settings, control: true }));
      this._child = child;
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on("data", (chunk) => this._serverSaid(chunk));
      }
      child.on("error", (e) => this._close(`adb could not run scrcpy-server: ${e.message}`));
      child.on("exit", (code) => this._close(`scrcpy-server on ${this.serial} exited${code === null ? "" : ` (${code})`}.`));
      this._connectUntilAnswered(Date.now() + START_TIMEOUT_MS);
      const timer = setTimeout(() => this._close(`scrcpy-server on ${this.serial} sent no frame within ${START_TIMEOUT_MS / 1000} s.`), START_TIMEOUT_MS);
      const nudge = setInterval(() => this.requestKeyFrame(), FIRST_FRAME_NUDGE_MS);
      try {
        await started;
      } finally {
        clearTimeout(timer);
        clearInterval(nudge);
      }
      this.startedAt = Date.now();
      this._log(`Screencast of ${this.serial}: ${this.name} ${this.width}x${this.height}, h264 up to ${this.settings.maxFps} fps`);
    } catch (e) {
      this._close(e.message);
      throw e;
    }
  }

  _serverSaid(chunk) {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      this._serverLog.push(line.trim());
      if (this._serverLog.length > SERVER_LOG_LINES) this._serverLog.shift();
    }
  }

  /**
   * In forward mode adb accepts before the server listens, then closes with nothing said: try again
   * until a byte comes. That byte is the video socket's; the server then waits for the control
   * socket, a second connection, before it says anything more.
   */
  _connectUntilAnswered(deadline) {
    if (this._closed) return;
    const socket = this._connect(this._port);
    let answered = false;
    socket.on("data", (chunk) => {
      if (!answered) {
        answered = true;
        this._socket = socket;
        this._openControl();
      }
      this._receive(chunk);
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (answered) return void this._close(this._closeReason ?? `The stream from ${this.serial} ended.`);
      if (Date.now() < deadline && !this._closed) setTimeout(() => this._connectUntilAnswered(deadline), CONNECT_RETRY_MS);
    });
  }

  _openControl() {
    const control = this._connect(this._port);
    this._control = control;
    // What the server sends back (clipboard, uhid output) is not used; read so it never backs up.
    control.on("data", () => {});
    control.on("error", () => {});
    control.on("close", () => {
      if (this._control === control) this._control = null;
    });
  }

  _receive(chunk) {
    for (const event of this._parser.push(chunk)) {
      if (event.type === "device") this.name = event.name;
      else if (event.type === "codec") {
        if (event.id !== CODEC_H264) this._close(`scrcpy-server sent codec 0x${event.id.toString(16)}, not h264.`);
      } else if (event.type === "disabled") this._close(event.error ? `scrcpy-server could not start the encoder on ${this.serial}.` : "scrcpy-server sent no video.");
      else if (event.type === "session") this._setSession(event.width, event.height);
      else if (event.type === "packet") this._video(event);
    }
  }

  /** The page's input, one at a time in order. Resolves null, or what to tell the person. */
  input(event) {
    const run = this._inputs.then(() => this._input(event));
    this._inputs = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async _input(event) {
    if (this._closed) return null;
    if (!this._control) return "The phone's control socket is not open.";
    const starts = event.type !== "touch" || event.action === "down";
    if (starts) {
      const refused = await this._mayAct();
      this._refusedGesture = event.type === "touch" && !!refused;
      if (refused) return refused;
    } else if (this._refusedGesture) return null;
    const { width, height } = this;
    switch (event.type) {
      case "touch":
        this._write(touchMessage({ action: TOUCH[event.action === "cancel" ? "up" : event.action], x: event.x * width, y: event.y * height, width, height }));
        return null;
      case "scroll":
        this._write(scrollMessage({ x: event.x * width, y: event.y * height, width, height, h: -event.dx * NOTCHES_PER_PICTURE, v: -event.dy * NOTCHES_PER_PICTURE }));
        return null;
      case "key":
        this._write(keyMessage(0, KEYCODES[event.key]));
        this._write(keyMessage(1, KEYCODES[event.key]));
        return null;
      case "text":
        for (const message of textMessages(event.text)) this._write(message);
        return null;
      case "video":
        return "This cast is already video, over adb.";
      default:
        return null;
    }
  }

  /**
   * A viewer cannot decode until the next key frame: scrcpy-server restarts the capture, which sends
   * one. Only once the capture runs (its session came): a reset before that kills the server's
   * controller (a NullPointerException in scrcpy 5.0.1) and with it the stream.
   */
  requestKeyFrame() {
    if (!this._closed && this._session) this._write(resetVideoMessage());
  }

  _write(message) {
    this._control?.write(message);
  }

  _close(reason) {
    this._closeReason ??= reason;
    if (!super._close(reason, this._serverLog.length ? `\nscrcpy-server said:\n${this.serverLog}` : "")) return;
    this._socket?.destroy();
    this._control?.destroy();
    this._child?.kill();
    if (this._port) this._adb(["forward", "--remove", `tcp:${this._port}`], { serial: this.serial, timeout: ADB_TIMEOUT_MS }).catch(() => {});
  }
}

/** A setting from the tool's arguments, within its limits, else [fallback]. */
function setting(name, value, fallback) {
  const [min, max] = LIMITS[name];
  const number = Number(value);
  if (value === undefined || value === null || value === "") return fallback;
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${name === "maxFps" ? "max_fps" : "max_size"} takes a whole number from ${min} to ${max}.`);
  return number;
}

/** A cast's settings for [kind] from what was asked: defaults for what was not. */
function settingsFor(kind, { max_fps, max_size } = {}) {
  const defaults = DEFAULTS[kind];
  return { ...defaults, maxFps: setting("maxFps", max_fps, defaults.maxFps), maxSize: setting("maxSize", max_size, defaults.maxSize) };
}

/** The first line of [reason], ending in one full stop. */
const sentence = (reason) => String(reason).split("\n")[0].replace(/[. ]*$/, ".");

/** What the page says while a lost stream is being reached again; [leftAdb]: the phone is no longer on adb. */
function lostMessage(cast, reason, leftAdb, relay) {
  if (cast.kind !== "adb") return `${sentence(reason)} Reconnecting.`;
  if (!leftAdb) return `${sentence(reason)} Starting it again.`;
  if (relay) return "The phone left adb (unplugged, or Wireless debugging dropped). Continuing through CodeDroid.";
  return "The phone left adb (unplugged, or Wireless debugging dropped). Connect it again and the stream continues here.";
}

function isLoopback(hostHeader) {
  const host = String(hostHeader ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function originAllowed(origin, hostHeader) {
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    return isLoopback(url.host) && url.host === String(hostHeader);
  } catch (e) {
    return false;
  }
}

/** A page message as input, or null for anything malformed: {type, ...} with its values checked. */
export function pageInput(message) {
  if (!message || typeof message !== "object") return null;
  switch (message.type) {
    case "touch":
      return ["down", "move", "up", "cancel"].includes(message.action) && unit(message.x) && unit(message.y)
        ? { type: "touch", action: message.action, x: message.x, y: message.y }
        : null;
    case "scroll": {
      const delta = (value) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 10;
      return unit(message.x) && unit(message.y) && delta(message.dx) && delta(message.dy)
        ? { type: "scroll", x: message.x, y: message.y, dx: message.dx, dy: message.dy }
        : null;
    }
    case "key":
      return KEYS.has(message.key) ? { type: "key", key: message.key } : null;
    case "text":
      return typeof message.text === "string" && message.text.length > 0 && message.text.length <= MAX_TEXT_CHARS ? { type: "text", text: message.text } : null;
    case "video":
      return { type: "video" };
    case "sync":
      return { type: "sync" };
    default:
      return null;
  }
}

/**
 * The daemon's screencasts: one per phone, shared by every viewer and every MCP client.
 *
 * @param {object} options
 * @param {import("./phones.js").Phones} options.phones  the pairings, to name a phone as other tools do
 * @param {((args: string[], opts?: object) => Promise<string>) | null} [options.adb]  null: no adb, every cast through CodeDroid
 * @param {(serial: string, command: string) => import("child_process").ChildProcess} [options.spawnShell]
 * @param {(port: number) => net.Socket} [options.connect]
 * @param {() => Promise<string>} [options.serverJar]  ensureScrcpyServer by default
 * @param {(pairing: object) => Promise<import("@modelcontextprotocol/sdk/shared/transport.js").Transport>} [options.openPhone]
 *   a started link of the cast's own to a paired phone (the daemon's transportTo)
 * @param {() => Promise<unknown>} [options.scanLocal]  reads which paired phones are on adb now (LocalPhones.scan), so a
 *   phone named by its serial is known as its pairing
 * @param {number} [options.idleMs]
 * @param {object} [options.relayTiming]  RelaySource's timings (relay-cast.js RELAY_TIMING), for tests
 * @param {Partial<typeof RECOVERY>} [options.recovery]  for tests
 * @param {(msg: string) => void} [options.log]
 */
export class ScreencastHub {
  constructor({ phones, adb = adbRunner(), spawnShell, connect, serverJar, openPhone = null, scanLocal = null, idleMs = IDLE_MS, relayTiming, recovery = {}, env = process.env, log = () => {} }) {
    this._phones = phones;
    this._adb = adb;
    this._env = env;
    this._ownSpawn = !spawnShell;
    this._spawnShell = spawnShell ?? ((serial, command) => this._spawnAdbShell(serial, command));
    this._connect = connect;
    this._serverJar = serverJar ?? (() => ensureScrcpyServer({ env }));
    this._openPhone = openPhone;
    this._scanLocal = scanLocal;
    this._idleMs = idleMs;
    this._relayTiming = relayTiming;
    this._recovery = { ...RECOVERY, ...recovery };
    this._log = log;
    /** The daemon's address, set once it listens: http://127.0.0.1:<port> */
    this.baseUrl = null;
    /** key (phone:<device id> for a paired phone, else its adb serial) → cast */
    this._casts = new Map();
    /** key → the start under way */
    this._starting = new Map();
    this._byToken = new Map();
    /** token of an ended cast → {selector, adb, maxFps, maxSize, label, reason, nextToken} */
    this._ended = new Map();
    this._wss = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT_BYTES });
    this._adbBinary = null;
    this._closed = false;
  }

  _spawnAdbShell(serial, command) {
    const child = spawn(this._adbBinary, ["-s", serial, "shell", command], { stdio: ["ignore", "pipe", "pipe"] });
    return child;
  }

  /** The devices on adb, ready; none without adb or when it cannot be run. */
  async _attached() {
    if (!this._adb) return [];
    try {
      return parseDevicesLong(await this._adb(["devices", "-l"], { timeout: ADB_TIMEOUT_MS })).filter((d) => d.state === "device");
    } catch (e) {
      return [];
    }
  }

  /**
   * The phone [selector] names, and how to reach it: {kind: "adb", key, serial, model,
   * pairing, label} when it is on adb (an adb serial itself, a pairing's, a pairing matched by model, or an
   * adb model), else {kind: "phone", key, pairing, label} through CodeDroid.
   */
  async targetFor(selector) {
    try {
      return await this._targetFor(selector);
    } catch (e) {
      // Not found, as opposed to found and failing to start.
      e.lookup = true;
      throw e;
    }
  }

  async _targetFor(selector) {
    const wanted = String(selector ?? "").trim();
    const [attached] = await Promise.all([this._attached(), this._scanLocal?.().catch(() => {})]);
    const list = attached.length ? attached.map((d) => `${d.serial}${d.model ? ` (${d.model})` : ""}`).join(", ") : "none";
    // A paired phone is one cast whichever way it is reached, so the cast can move between them.
    const onAdb = (device, pairing, label) => ({ kind: "adb", key: pairing ? `phone:${deviceKey(pairing)}` : device.serial, serial: device.serial, model: device.model ?? null, pairing, label });
    const pairings = this._phones.sync().map((e) => e.pairing);
    const own = attached.find((d) => d.serial === wanted);
    if (own) {
      // A paired phone named by its serial keeps its pairing, so the page's input still asks its lease.
      const paired = pairings.find((p) => p.serial === own.serial);
      return onAdb(own, paired ?? null, paired ? describeHost(paired) : (own.model ?? own.serial));
    }
    let pairing;
    if (wanted) {
      try {
        pairing = findHost(pairings, wanted);
      } catch (e) {
        // Not a pairing: a device on adb named by its model, as adb lists it, such as an emulator with no CodeDroid.
        const byModel = attached.filter((d) => d.model?.toLowerCase().includes(wanted.toLowerCase()));
        if (byModel.length === 1) return onAdb(byModel[0], null, byModel[0].model);
        throw new Error(this._adb ? `${e.message} On adb: ${list}.` : e.message);
      }
    } else if (pairings.length === 1) pairing = pairings[0];
    else if (!pairings.length && attached.length === 1) return onAdb(attached[0], null, attached[0].model ?? attached[0].serial);
    else if (!pairings.length) throw new Error(this._adb ? `Name the phone with device: on adb are ${list}.` : "This computer is not paired with a phone.");
    else throw new Error(`${pairings.length} phones are paired; say which with device (an id, a model, or an adb serial): ${pairings.map(describeHost).join(", ")}.`);
    const label = describeHost(pairing);
    const bySerial = pairing.serial && attached.find((d) => d.serial === pairing.serial);
    if (bySerial) return onAdb(bySerial, pairing, label);
    const matches = attached.filter((d) => d.model && pairing.device?.model && modelMatches(pairing.device.model, d.model));
    if (matches.length === 1) return onAdb(matches[0], pairing, label);
    if (matches.length > 1) throw new Error(`Several devices on adb are ${pairing.device.model}; pass its adb serial as device: ${list}.`);
    if (!this._openPhone) {
      throw new Error(`${label} is not on this computer's adb (on adb: ${list}). Connect the phone with USB debugging or Wireless debugging, then try again.`);
    }
    return { kind: "phone", key: `phone:${deviceKey(pairing)}`, pairing, label };
  }

  /** Starts a cast of the phone, or returns the one running: {url, source, mode, label, name, width, height, settings, reused, ...}. */
  async start({ device, max_fps, max_size } = {}) {
    if (this._closed) throw new Error("The daemon is shutting down.");
    if (!this.baseUrl) throw new Error("The daemon is not listening yet.");
    const target = await this.targetFor(device);
    const requested = { max_fps, max_size };
    const settings = settingsFor(target.kind, requested);
    // A start under way for this phone: wait for it (sharing its error) rather than run a second source.
    for (let pending; (pending = this._starting.get(target.key)); ) await pending;
    const running = this._casts.get(target.key);
    if (running) {
      this._touch(running);
      return this._describe(running, true);
    }
    const launch = this._launch(target, settings, requested);
    this._starting.set(target.key, launch);
    try {
      return this._describe(await launch, false);
    } finally {
      if (this._starting.get(target.key) === launch) this._starting.delete(target.key);
    }
  }

  /** A source for [target], not started. */
  async _source(target, settings) {
    if (target.kind === "phone") {
      return new RelaySource({
        open: () => this._openPhone(target.pairing),
        label: target.label,
        name: target.pairing.device?.model ?? target.label,
        settings,
        timing: this._relayTiming,
        log: this._log,
      });
    }
    if (this._ownSpawn) this._adbBinary ??= await findAdb(this._env);
    return new ScrcpySource({
      serial: target.serial,
      jar: await this._serverJar(),
      adb: this._adb,
      spawnShell: this._spawnShell,
      connect: this._connect,
      ...settings,
      mayAct: () => this._mayAct(target),
      log: this._log,
    });
  }

  /** [target]'s way through CodeDroid, when it is a paired phone on adb that CodeDroid can reach too. */
  _relayTarget(target) {
    if (target.kind !== "adb" || !target.pairing || !this._openPhone) return null;
    return { kind: "phone", key: target.key, pairing: target.pairing, label: target.label };
  }

  async _launch(target, settings, requested) {
    const cast = {
      token: randomBytes(16).toString("hex"),
      key: target.key,
      kind: target.kind,
      label: target.label,
      pairing: target.pairing ?? null,
      // How to reach the phone again: a paired phone by its pairing, so it moves between adb and
      // CodeDroid; one with no pairing by its serial, or its model when it comes back under another.
      restart: {
        selector: target.pairing ? deviceKey(target.pairing) : target.serial,
        adb: target.kind === "adb" ? { serial: target.serial, model: target.model } : null,
        requested,
      },
      source: null,
      viewers: new Map(),
      idleTimer: null,
      keyFrameAskedAt: 0,
      // Set while the stream is lost and the hub looks for another: {reason, since}.
      recovering: null,
      // A source starting to replace the running one (recovery, or adb back for a cast through CodeDroid).
      pending: null,
      pendingSource: null,
      upgradeTimer: null,
      upgradeAfter: 0,
      done: false,
    };
    this._casts.set(target.key, cast);
    this._byToken.set(cast.token, cast);
    try {
      let source = await this._source(target, settings);
      this._use(cast, source);
      try {
        await source.start();
      } catch (e) {
        // scrcpy-server failing on a paired phone: CodeDroid can still send the picture.
        const relay = !cast.done && !source.stopped && this._relayTarget(target);
        if (!relay) throw e;
        this._log(`Screencast of ${target.label} over adb failed (${e.message.split("\n")[0]}): through CodeDroid instead`);
        source = await this._source(relay, settingsFor("phone", requested));
        this._use(cast, source);
        cast.kind = "phone";
        await source.start().catch((relayError) => {
          throw new Error(`${e.message}\nThrough CodeDroid: ${relayError.message}`);
        });
      }
    } catch (e) {
      if (!cast.done) this._end(cast);
      // Its URL was never given out: no page to restart it from.
      this._ended.delete(cast.token);
      throw e;
    }
    this._touch(cast);
    this._watch(cast);
    return cast;
  }

  /** [source] becomes [cast]'s: its end is the cast's to handle. */
  _use(cast, source) {
    cast.source = source;
    source.onclose = (reason) => {
      // Before its first frame a source's start() fails instead, for its caller to handle.
      if (cast.source !== source || cast.done || !source.startedAt) return;
      // Stopped here, or by the person on the phone: the cast ends. Anything else is a lost stream.
      if (source.stopped) return this._end(cast, reason);
      this._recover(cast, reason);
    };
  }

  /**
   * The stream died under its viewers (the cable pulled, the link dropped, the server crashed): the
   * page says so over the last frame while the hub reaches the phone again, the best way it can now,
   * for up to RECOVER_MS. Only then does the cast end.
   */
  async _recover(cast, reason) {
    if (cast.recovering || cast.done) return;
    clearInterval(cast.upgradeTimer);
    cast.recovering = { reason, since: Date.now(), message: null };
    const wasAdb = cast.kind === "adb";
    const leftAdb = wasAdb && !(await this._attached()).some((d) => d.serial === cast.source.serial);
    cast.recovering.message = lostMessage(cast, reason, leftAdb, !!(cast.pairing && this._openPhone && !cast.pairing.local));
    this._log(`Screencast of ${cast.label} lost: ${sentence(reason)} Reconnecting.`);
    this._tell(cast, { type: "reconnecting", message: cast.recovering.message });
    const deadline = Date.now() + this._recovery.windowMs;
    let relayRefused = null;
    let lastError = null;
    for (let attempt = 0; ; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, this._recovery.delays[Math.min(attempt - 1, this._recovery.delays.length - 1)]));
      if (cast.pending) await cast.pending.catch(() => {});
      if (cast.done || !cast.recovering) return;
      let target = null;
      try {
        target = await this._reachAgain(cast);
        if (target.kind === "phone" && relayRefused) throw relayRefused;
        await this._replace(cast, target);
        return;
      } catch (e) {
        lastError = e;
        // A refusal from the phone (an old CodeDroid, a computer it stopped) stands: wait for adb instead.
        if (target?.kind === "phone" && (e.refusal || e instanceof PhoneDeniedError)) relayRefused = e;
        // The page says what stands in the way as soon as it is known, not "continuing" for a minute.
        if (target?.kind === "phone" && !cast.done && cast.recovering) {
          const left = leftAdb ? "The phone left adb. " : "";
          const message = relayRefused === e ? `${left}${sentence(e.message)} The stream continues here once it is on adb again.` : `${left}Not through CodeDroid yet: ${sentence(e.message)} Still trying.`;
          if (message !== cast.recovering.message) {
            cast.recovering.message = message;
            this._log(`Screencast of ${cast.label}: ${message}`);
            this._tell(cast, { type: "reconnecting", message });
          }
        }
      }
      if (cast.done || !cast.recovering) return;
      if (Date.now() >= deadline) break;
    }
    const why = relayRefused?.message ?? (wasAdb || !lastError ? `${cast.label} did not come back on this computer's adb.` : lastError.message);
    this._end(cast, `${sentence(reason)} ${why}`);
  }

  /** Where [cast]'s phone is now: adb when it is on it, else CodeDroid; throws when it is on neither. */
  async _reachAgain(cast) {
    try {
      return await this.targetFor(await this._restartSelector({ ...cast.restart, label: cast.label }));
    } catch (e) {
      throw new Error(`${cast.label} is not on this computer's adb. Connect it over USB or Wireless debugging.`);
    }
  }

  /** Starts [target]'s source for [cast] and, once it has a frame, moves the viewers onto it. */
  async _replace(cast, target) {
    const source = await this._source(target, settingsFor(target.kind, cast.restart.requested));
    const run = source.start();
    cast.pending = run;
    cast.pendingSource = source;
    try {
      await run;
    } finally {
      if (cast.pending === run) {
        cast.pending = null;
        cast.pendingSource = null;
      }
    }
    if (cast.done) {
      source.stop("stopped");
      return;
    }
    this._swap(cast, source, target);
  }

  _swap(cast, source, target) {
    const old = cast.source;
    const fromKind = cast.kind;
    this._use(cast, source);
    cast.kind = target.kind;
    cast.recovering = null;
    if (target.pairing) cast.pairing = target.pairing;
    if (target.kind === "adb") {
      cast.restart.adb = { serial: target.serial, model: target.model };
      if (!target.pairing) cast.restart.selector = target.serial;
    }
    // A phone with no pairing back under another serial: the cast follows it.
    if (cast.key !== target.key && !this._casts.has(target.key)) {
      if (this._casts.get(cast.key) === cast) this._casts.delete(cast.key);
      cast.key = target.key;
      this._casts.set(cast.key, cast);
    }
    for (const [ws, viewer] of cast.viewers) {
      viewer.unsubscribe();
      this._hello(cast, ws);
      viewer.unsubscribe = source.subscribe(viewer.deliver);
    }
    source.refresh?.();
    if (old && old !== source) {
      old.onclose = null;
      old.stop("replaced");
    }
    const how = target.kind === "adb" ? `video over adb (${target.serial})` : source.mode === "h264" ? "video through CodeDroid" : "screenshots through CodeDroid, about 3 a second";
    this._log(`Screencast of ${cast.label} ${fromKind === target.kind ? "reconnected" : "switched"}: ${how}`);
    this._tell(cast, { type: "notice", message: `${fromKind === target.kind ? "Reconnected" : "Switched"}: ${how}.` });
    this._watch(cast);
  }

  /** A cast through CodeDroid of a phone that comes onto adb moves to adb's video, once that runs. */
  _watch(cast) {
    clearInterval(cast.upgradeTimer);
    cast.upgradeTimer = null;
    if (cast.kind !== "phone" || !this._adb || cast.done) return;
    cast.upgradeTimer = setInterval(() => this._upgrade(cast), this._recovery.upgradeMs);
    cast.upgradeTimer.unref?.();
  }

  async _upgrade(cast) {
    if (cast.done || cast.recovering || cast.pending || cast.kind !== "phone" || Date.now() < cast.upgradeAfter) return;
    cast.upgradeAfter = Date.now() + this._recovery.upgradeMs * 2;
    let target;
    try {
      target = await this.targetFor(cast.restart.selector);
    } catch (e) {
      return;
    }
    if (target.kind !== "adb" || cast.done || cast.recovering || cast.pending) return;
    try {
      await this._replace(cast, target);
    } catch (e) {
      // Not over adb this time (scrcpy-server failed): stay through CodeDroid, and try later.
      cast.upgradeAfter = Date.now() + this._recovery.upgradeRetryMs;
      this._log(`Screencast of ${cast.label} stays through CodeDroid: adb failed (${e.message.split("\n")[0]})`);
    }
  }

  /**
   * Starts again the phone's cast that ran under [token], as start() would now (adb or CodeDroid,
   * whichever reaches it), resolving start()'s description. Pages of one ended cast share one new cast.
   */
  async restart(token) {
    if (this._closed) throw new Error("The daemon is shutting down.");
    const running = this._byToken.get(token);
    if (running) {
      this._touch(running);
      return this._describe(running, true);
    }
    const ended = this._ended.get(token);
    if (!ended) throw Object.assign(new Error("No such screencast: the daemon has restarted since. Start a new one with the screencast tool or npx -y @codedroid/mcp screencast."), { status: 404 });
    const next = ended.nextToken && this._byToken.get(ended.nextToken);
    if (next) {
      this._touch(next);
      return this._describe(next, true);
    }
    const cast = await this.start({ device: await this._restartSelector(ended), ...ended.requested }).catch(async (e) => {
      // A phone that was on adb and is not now: say so, not why another way to reach it failed.
      if (ended.adb && !(await this._attached()).some((d) => d.serial === ended.adb.serial)) throw this._unplugged(ended, e);
      throw e;
    });
    ended.nextToken = /\/cast\/([0-9a-f]{32})\//.exec(cast.url)[1];
    return cast;
  }

  /** How to name a cast's phone to targetFor() now: a phone with no pairing by its serial, or by its model under a new one. */
  async _restartSelector(ended) {
    if (!ended.adb || ended.selector !== ended.adb.serial) return ended.selector;
    const attached = await this._attached();
    if (attached.some((d) => d.serial === ended.adb.serial)) return ended.selector;
    const same = ended.adb.model ? attached.filter((d) => d.model === ended.adb.model) : [];
    if (same.length === 1) return same[0].serial;
    throw this._unplugged(ended);
  }

  /** [cause]: why CodeDroid could not reach it either, when it was asked. */
  _unplugged(ended, cause = null) {
    const through = cause && !cause.lookup ? ` Through CodeDroid: ${cause.message}` : "";
    return new Error(`${ended.label} (${ended.adb.serial}) is not on this computer's adb. Connect it over USB or Wireless debugging, then try again.${through}`);
  }

  /**
   * Whether the page may act on a phone over adb now, as the phone's lease says (CodeDroid's
   * device_info): null, or why not. scrcpy's input never passes CodeDroid, so this is the only
   * check; a phone with no CodeDroid link (an emulator) has no lease to cross. Asked at most every
   * LEASE_CHECK_MS.
   */
  async _mayAct(target) {
    const now = Date.now();
    if (target.leaseCheck && now - target.leaseCheck.at < LEASE_CHECK_MS) return target.leaseCheck.answer;
    let answer = null;
    const key = target.pairing && deviceKey(target.pairing);
    const client = key && this._phones.sync().find((e) => deviceKey(e.pairing) === key)?.manager?.current;
    if (client) {
      try {
        const result = await client.request(
          { method: "tools/call", params: { name: "device_info", arguments: {} } },
          CallToolResultSchema,
          { timeout: LEASE_CHECK_TIMEOUT_MS },
        );
        const info = JSON.parse(result.content?.[0]?.text ?? "{}");
        if (info.task_running) answer = "CodeDroid is running a task on the phone: wait for it, or stop it there.";
        else if (info.status === "in_use" && info.lease && !info.lease.yours && !info.lease.same_computer) {
          answer = `${info.lease.holder} is using this phone${info.lease.purpose ? ` for "${info.lease.purpose}"` : ""}; it is free in ${info.lease.frees_in_s} s at most.`;
        }
      } catch (e) {
        // No word from CodeDroid: adb's own authorization stands.
      }
    }
    target.leaseCheck = { at: now, answer };
    return answer;
  }

  _describe(cast, reused) {
    const { source } = cast;
    return {
      url: `${this.baseUrl}/cast/${cast.token}/`,
      source: cast.kind,
      mode: source.mode,
      ...(cast.kind === "adb" ? { serial: source.serial } : { video: source.video }),
      ...(cast.recovering ? { state: "reconnecting" } : {}),
      label: cast.label,
      name: source.name,
      width: source.width,
      height: source.height,
      settings: source.settings,
      viewers: cast.viewers.size,
      frames: source.frames,
      bytes: source.bytes,
      startedAt: source.startedAt,
      reused,
    };
  }

  /** Every running cast. */
  status() {
    return [...this._casts.values()].map((cast) => this._describe(cast, true));
  }

  /** Stops the cast of the phone [device] names (every cast with none); resolves how many stopped. */
  async stop({ device } = {}) {
    let casts;
    if (device === undefined || device === null || device === "") casts = [...this._casts.values()];
    else {
      const wanted = String(device).trim();
      let key;
      try {
        key = (await this.targetFor(device)).key;
      } catch (e) {
        key = wanted;
      }
      // A phone off adb now, named by its serial: the cast still knows it.
      casts = [this._casts.get(key) ?? [...this._casts.values()].find((c) => c.restart.adb?.serial === wanted || c.restart.selector === wanted)].filter(Boolean);
    }
    for (const cast of casts) this._end(cast, "stopped");
    return casts.length;
  }

  /** The cast ends: its source and any starting one stop; [reason]: why, for the page to say before its socket closes. */
  _end(cast, reason) {
    if (cast.done) return;
    cast.done = true;
    clearTimeout(cast.idleTimer);
    clearInterval(cast.upgradeTimer);
    cast.recovering = null;
    if (reason) this._log(`Screencast of ${cast.label} ended: ${reason}`);
    cast.source?.stop(reason ?? "stopped");
    cast.pendingSource?.stop("stopped");
    if (this._casts.get(cast.key) === cast) this._casts.delete(cast.key);
    this._byToken.delete(cast.token);
    this._ended.set(cast.token, { ...cast.restart, label: cast.label, reason: String(reason ?? "The stream ended."), nextToken: null });
    if (this._ended.size > ENDED_KEPT) this._ended.delete(this._ended.keys().next().value);
    for (const ws of cast.viewers.keys()) {
      if (reason && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "ended", reason: String(reason) }));
      ws.close(1001, "the screencast ended");
    }
    cast.viewers.clear();
  }

  /** A start or a viewer: the idle clock starts again, and stops while someone watches. */
  _touch(cast) {
    clearTimeout(cast.idleTimer);
    cast.idleTimer = null;
    if (cast.viewers.size) return;
    cast.idleTimer = setTimeout(() => {
      if (!cast.viewers.size) this._end(cast, `nobody watched for ${Math.round(this._idleMs / 1000)} s`);
    }, this._idleMs);
    cast.idleTimer.unref?.();
  }

  _castFor(req, url) {
    if (!isLoopback(req.headers.host) || !originAllowed(req.headers.origin, req.headers.host)) return { status: 403 };
    const match = /^\/cast\/([0-9a-f]{32})\/(ws)?$/.exec(url.pathname);
    if (!match) return { status: 404 };
    const cast = this._byToken.get(match[1]);
    return cast ? { cast, ws: match[2] === "ws" } : { status: 404 };
  }

  /** Serves /cast/<token>/ (the page); true when the request was one of this hub's. */
  handleRequest(req, res, url) {
    if (!url.pathname.startsWith("/cast/")) return false;
    const restart = /^\/cast\/([0-9a-f]{32})\/restart$/.exec(url.pathname);
    if (restart) {
      this._handleRestart(req, res, restart[1]);
      return true;
    }
    const { status, cast, ws } = this._castFor(req, url);
    // An ended cast's page still opens, on why it ended and its Restart button.
    const ended = status === 404 && req.method === "GET" && this._ended.get(/^\/cast\/([0-9a-f]{32})\/$/.exec(url.pathname)?.[1]);
    if (ended) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page({ label: ended.label }, ended.reason));
      return true;
    }
    if (status) {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(status === 403 ? "localhost only" : "no such screencast; start one with the screencast tool");
      return true;
    }
    if (ws) {
      res.writeHead(426, { "content-type": "text/plain; charset=utf-8" }).end("WebSocket only");
      return true;
    }
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return true;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page(cast));
    return true;
  }

  /** POST /cast/<token>/restart, from the page's Restart button: {url, label} of the cast to go to, or {error}. */
  async _handleRestart(req, res, token) {
    const json = (status, body) => res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
    if (!isLoopback(req.headers.host) || !originAllowed(req.headers.origin, req.headers.host)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("localhost only");
      return;
    }
    if (req.method !== "POST") return json(405, { error: "POST only" });
    try {
      const cast = await this.restart(token);
      json(200, { url: cast.url, label: cast.label });
    } catch (e) {
      json(e.status === 404 ? 404 : 502, { error: e.message });
    }
  }

  /** The page's WebSocket at /cast/<token>/ws; true when the upgrade was one of this hub's. */
  handleUpgrade(req, socket, head) {
    const url = new URL(req.url, `http://${req.headers.host ?? "127.0.0.1"}`);
    if (!url.pathname.startsWith("/cast/")) return false;
    const { status, cast, ws } = this._castFor(req, url);
    if (status || !ws) {
      socket.write(`HTTP/1.1 ${status ?? 404} ${status === 403 ? "Forbidden" : "Not Found"}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return true;
    }
    this._wss.handleUpgrade(req, socket, head, (client) => this._attach(cast, client));
    return true;
  }

  /** What a viewer is told of the cast's source, when it joins and when the source changes. */
  _hello(cast, ws) {
    const { source } = cast;
    if (ws.readyState !== ws.OPEN) return;
    ws.send(
      JSON.stringify({
        type: "hello",
        source: cast.kind,
        mode: source.mode,
        video: source.video ?? null,
        label: cast.label,
        name: source.name,
        width: source.width,
        height: source.height,
        settings: source.settings,
        bridge: VERSION,
      }),
    );
  }

  /** [message] to every viewer of [cast]. */
  _tell(cast, message) {
    const text = JSON.stringify(message);
    for (const ws of cast.viewers.keys()) if (ws.readyState === ws.OPEN) ws.send(text);
  }

  _attach(cast, ws) {
    this._touch(cast);
    this._hello(cast, ws);
    let waitingForKey = false;
    const deliver = (packet, event) => {
      if (ws.readyState !== ws.OPEN) return;
      if (typeof packet === "string") return void ws.send(packet);
      const resync = event.type === "session" || event.config;
      if (!resync && !waitingForKey && !event.keyFrame && event.type !== "jpeg" && ws.bufferedAmount > VIEWER_BACKLOG_BYTES) {
        waitingForKey = true;
        this._askKeyFrame(cast);
      }
      if (event.type === "jpeg" && ws.bufferedAmount > VIEWER_BACKLOG_BYTES) return;
      if (waitingForKey && !resync && !event.keyFrame) return;
      waitingForKey = false;
      ws.send(packet, { binary: true });
    };
    // The last picture even while the stream is lost: the page shows it under what it says.
    cast.viewers.set(ws, { deliver, unsubscribe: cast.source.subscribe(deliver) });
    if (cast.recovering) ws.send(JSON.stringify({ type: "reconnecting", message: cast.recovering.message ?? sentence(cast.recovering.reason) }));
    else cast.source.refresh?.();
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let event;
      try {
        event = pageInput(JSON.parse(String(data)));
      } catch (e) {
        event = null;
      }
      if (!event) return;
      // A page that cannot decode (its decoder failed, a key frame lost) starts over from what the
      // source keeps, as a new viewer does; only with nothing kept is the phone asked.
      if (event.type === "sync") {
        if (!cast.source.replay(deliver)) this._askKeyFrame(cast);
        return;
      }
      if (cast.recovering) return;
      cast.source.input?.(event).then(
        (notice) => notice && ws.readyState === ws.OPEN && ws.send(JSON.stringify({ type: "notice", message: notice })),
        () => {},
      );
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      cast.viewers.get(ws)?.unsubscribe();
      cast.viewers.delete(ws);
      if (this._casts.get(cast.key) === cast) this._touch(cast);
    });
  }

  /** A key frame for a viewer that needs one, at most every KEY_FRAME_ASK_MS for the cast. */
  _askKeyFrame(cast) {
    const now = Date.now();
    if (now - cast.keyFrameAskedAt < KEY_FRAME_ASK_MS) return;
    cast.keyFrameAskedAt = now;
    cast.source.requestKeyFrame?.();
  }

  async close() {
    this._closed = true;
    for (const cast of [...this._casts.values()]) this._end(cast, "the daemon is shutting down");
    await new Promise((resolve) => this._wss.close(resolve));
  }
}

/** [value] as a script literal that cannot close the page's <script>. */
const scriptValue = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

/** The viewer page; [endedReason]: the cast has ended, and the page opens on why, with Restart. */
function page(cast, endedReason = null) {
  return `<!doctype html>
<meta charset="utf-8">
<title>CodeDroid screencast</title>
<style>
  body { margin: 0; font: 14px system-ui, sans-serif; background: #111; color: #ddd; display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 12px; }
  canvas { max-height: 82vh; max-width: 95vw; border-radius: 12px; background: #000; touch-action: none; outline: none; }
  canvas.control { cursor: pointer; }
  #bar { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; justify-content: center; }
  button { font: inherit; color: #eee; background: #2a2a2a; border: 1px solid #3a3a3a; border-radius: 8px; padding: 5px 12px; cursor: pointer; }
  button:hover { background: #353535; }
  button[hidden] { display: none; }
  label { color: #aaa; display: flex; gap: 4px; align-items: center; margin-left: 6px; }
  #status { color: #999; min-height: 1.2em; }
  #notice { color: #e8b04a; min-height: 1.2em; text-align: center; max-width: 95vw; }
  #ended { position: fixed; inset: 0; background: rgba(8, 8, 8, .78); display: flex; align-items: center; justify-content: center; padding: 16px; }
  #ended[hidden] { display: none; }
  #ended .card { background: #1c1c1e; border: 1px solid #3a3a3d; border-radius: 12px; padding: 28px 32px; max-width: 440px; text-align: center; }
  #ended h1 { font-size: 22px; margin: 0 0 10px; color: #fff; }
  #ended-reason { font-size: 15px; color: #f2f2f2; overflow-wrap: anywhere; }
  #ended-hint { color: #aaa; line-height: 1.5; margin: 12px 0 20px; }
  #restart { background: #fff; color: #111; border: 0; font-weight: 600; font-size: 16px; padding: 11px 26px; border-radius: 999px; }
  #restart:hover { background: #e6e6e6; }
  #restart:disabled { opacity: .55; cursor: default; }
  #restart-error { color: #ff9a9a; margin-top: 14px; min-height: 1.2em; overflow-wrap: anywhere; }
  #restart-error:empty { display: none; }
  #reconnecting { position: fixed; inset: 0; background: rgba(8, 8, 8, .55); display: flex; align-items: center; justify-content: center; padding: 16px; }
  #reconnecting[hidden] { display: none; }
  #reconnecting .card { background: #1c1c1e; border: 1px solid #3a3a3d; border-radius: 12px; padding: 22px 28px; max-width: 420px; text-align: center; }
  #reconnecting h1 { font-size: 18px; margin: 0 0 8px; color: #fff; }
  #reconnecting-message { color: #ddd; line-height: 1.5; overflow-wrap: anywhere; }
  #reconnecting-hint { color: #999; margin: 10px 0 0; }
</style>
<div id="bar">
  <button data-key="back" title="Back">Back</button>
  <button data-key="home" title="Home">Home</button>
  <button data-key="recents" title="Recent apps">Recents</button>
  <button id="video" hidden title="Ask the phone to share its screen as video: someone taps Start on it">Video</button>
  <label title="Clicks, drags, scrolls and typing on this page go to the phone"><input type="checkbox" id="control"> Control</label>
</div>
<canvas id="screen" width="2" height="2" tabindex="0"></canvas>
<div id="status">Connecting</div>
<div id="notice"></div>
<div id="reconnecting" hidden role="status">
  <div class="card">
    <h1>Reconnecting</h1>
    <div id="reconnecting-message"></div>
    <p id="reconnecting-hint">The stream continues here by itself.</p>
  </div>
</div>
<div id="ended" hidden role="alert">
  <div class="card">
    <h1>Screencast ended</h1>
    <div id="ended-reason">The stream ended.</div>
    <p id="ended-hint">The picture behind this is the last frame, not live. If the phone was unplugged, connect it again over USB or Wireless debugging first, then restart.</p>
    <button id="restart" type="button">Restart screencast</button>
    <div id="restart-error"></div>
  </div>
</div>
<script>
  const canvas = document.getElementById("screen");
  const status = document.getElementById("status");
  const notice = document.getElementById("notice");
  const videoButton = document.getElementById("video");
  const controlBox = document.getElementById("control");
  const endedBox = document.getElementById("ended");
  const endedReason = document.getElementById("ended-reason");
  const restartButton = document.getElementById("restart");
  const restartError = document.getElementById("restart-error");
  const reconnectBox = document.getElementById("reconnecting");
  const reconnectMessage = document.getElementById("reconnecting-message");
  // Input waits while the page shows no live stream.
  const blocked = () => !endedBox.hidden || !reconnectBox.hidden;
  // Tries left to reopen a WebSocket that closed with no word from the daemon.
  let socketRetries = 5;
  const context = canvas.getContext("2d");
  const label = ${scriptValue(cast.label)};
  const initialEnded = ${scriptValue(endedReason)};
  let ws = null;
  let source = null;
  let mode = "h264";
  let decoder = null;
  let config = null;
  let haveKey = false;
  let frames = 0;
  let shown = 0;
  let lastTick = performance.now();
  let decodingJpeg = false;
  let nextJpeg = null;
  let noticeTimer = null;
  // Whether the status line may show the live rate: not over an error or the end of the cast.
  let live = false;
  // Why the cast ended, from the daemon just before it closes the socket.
  let ended = null;
  let recoverTimer = null;
  let recoveries = 0;
  // Seconds the decoder has waited for a key frame; past KEY_WAIT_S, one is asked for again.
  let keyWait = 0;
  const KEY_WAIT_S = 3;
  const say = (message) => { status.textContent = message; };
  const tell = (message) => {
    notice.textContent = message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.textContent = ""; }, 6000);
  };
  function showReconnecting(message) {
    live = false;
    reconnectMessage.textContent = message;
    reconnectBox.hidden = false;
    endedBox.hidden = true;
    document.title = "Reconnecting: " + label;
    say("Reconnecting: " + message);
  }
  function showEnded(reason) {
    live = false;
    reconnectBox.hidden = true;
    const why = (reason || "The stream ended").replace(/[. ]+$/, "") + ".";
    endedReason.textContent = why.charAt(0).toUpperCase() + why.slice(1);
    restartError.textContent = "";
    restartButton.disabled = false;
    restartButton.textContent = "Restart screencast";
    endedBox.hidden = false;
    document.title = "Screencast ended: " + label;
    say("Ended: " + why);
    restartButton.focus();
  }
  restartButton.addEventListener("click", async () => {
    restartButton.disabled = true;
    restartButton.textContent = "Restarting...";
    restartError.textContent = "";
    try {
      const res = await fetch("restart", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || "Restart failed (HTTP " + res.status + ").");
      location.href = body.url;
    } catch (e) {
      restartError.textContent = e.message === "Failed to fetch" ? "Could not reach the daemon on this computer." : e.message;
      restartButton.disabled = false;
      restartButton.textContent = "Try again";
    }
  });
  const send = (message) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); };
  controlBox.checked = localStorage.getItem("codedroid-cast-control") !== "off";
  const syncControl = () => {
    canvas.classList.toggle("control", controlBox.checked);
    localStorage.setItem("codedroid-cast-control", controlBox.checked ? "on" : "off");
  };
  // Focus off the box, or keys meant for the phone stay on it (and Space unticks it).
  controlBox.addEventListener("change", () => {
    syncControl();
    controlBox.blur();
    if (controlBox.checked) canvas.focus();
  });
  syncControl();
  const showVideoButton = () => { videoButton.hidden = !(source === "phone" && mode === "jpeg"); };
  function avcCodecString(bytes) {
    let start = 0;
    while (start < bytes.length && bytes[start] === 0) start++;
    if (start > 0 && bytes[start] === 1) start++; else start = 0;
    const hex = (byte) => byte.toString(16).padStart(2, "0");
    return "avc1." + hex(bytes[start + 1]) + hex(bytes[start + 2]) + hex(bytes[start + 3]);
  }
  function resetDecoder(codec) {
    clearTimeout(recoverTimer);
    recoverTimer = null;
    if (decoder && decoder.state !== "closed") decoder.close();
    const self = new VideoDecoder({
      output: (frame) => {
        if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
          canvas.width = frame.displayWidth;
          canvas.height = frame.displayHeight;
        }
        context.drawImage(frame, 0, 0);
        frame.close();
        shown++;
        recoveries = 0;
        if (!live && ws && ws.readyState === WebSocket.OPEN) live = true;
      },
      error: (e) => { if (decoder === self) recoverDecoder("Video decoder error: " + e.message); },
    });
    decoder = self;
    decoder.configure({ codec, optimizeForLatency: true });
    haveKey = false;
  }
  // A failed decoder is closed for good: a new one from the last config, and a key frame asked for.
  function recoverDecoder(why) {
    haveKey = false;
    live = false;
    say(why.replace(/[. ]+$/, "") + ". Recovering...");
    if (recoverTimer) return;
    recoverTimer = setTimeout(() => {
      recoverTimer = null;
      if (mode !== "h264" || !config || typeof VideoDecoder === "undefined") return;
      resetDecoder(avcCodecString(config));
      send({ type: "sync" });
    }, Math.min(5000, 500 * 2 ** recoveries++));
  }
  function setMode(next) {
    clearTimeout(recoverTimer);
    recoverTimer = null;
    mode = next;
    config = null;
    haveKey = false;
    if (decoder && decoder.state !== "closed") decoder.close();
    decoder = null;
    if (mode === "h264" && typeof VideoDecoder === "undefined") {
      live = false;
      say("This browser has no WebCodecs: open the page in Chrome, Edge, Safari 16.4+ or Firefox 130+.");
    }
    showVideoButton();
  }
  function drawJpeg(buffer) {
    if (decodingJpeg) { nextJpeg = buffer; return; }
    decodingJpeg = true;
    createImageBitmap(new Blob([buffer], { type: "image/jpeg" })).then((bitmap) => {
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      shown++;
    }, () => {}).finally(() => {
      decodingJpeg = false;
      const next = nextJpeg;
      nextJpeg = null;
      if (next) drawJpeg(next);
    });
  }
  function onPacket(buffer) {
    const view = new DataView(buffer);
    const high = view.getUint32(0);
    // A session packet: the size. A JPEG starts with 0xFF, never 0x80.
    if (buffer.byteLength === 12 && high === 0x80000000) {
      canvas.width = view.getUint32(4);
      canvas.height = view.getUint32(8);
      return;
    }
    if (mode === "jpeg") {
      frames++;
      drawJpeg(buffer);
      return;
    }
    const data = new Uint8Array(buffer, 12);
    const isConfig = !!(high & 0x40000000);
    const isKey = !!(high & 0x20000000);
    const pts = (high & 0x1fffffff) * 4294967296 + view.getUint32(4);
    if (isConfig) {
      config = data;
      if (typeof VideoDecoder !== "undefined") resetDecoder(avcCodecString(data));
      return;
    }
    if (!decoder || decoder.state !== "configured") return;
    if (!haveKey) {
      if (!isKey || !config) return;
      haveKey = true;
    }
    let chunkData = data;
    if (isKey && config) {
      chunkData = new Uint8Array(config.length + data.length);
      chunkData.set(config, 0);
      chunkData.set(data, config.length);
    }
    try {
      decoder.decode(new EncodedVideoChunk({ type: isKey ? "key" : "delta", timestamp: pts, data: chunkData }));
    } catch (e) {
      return recoverDecoder("Video decoder error: " + e.message);
    }
    frames++;
  }
  function connect() {
    ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + location.pathname + "ws");
    ws.binaryType = "arraybuffer";
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return onPacket(event.data);
      const message = JSON.parse(event.data);
      if (message.type === "hello") {
        source = message.source;
        document.title = "CodeDroid screencast: " + (message.label || message.name || "");
        live = true;
        endedBox.hidden = true;
        reconnectBox.hidden = true;
        socketRetries = 5;
        showVideoButton();
        say("Live: " + (message.label || message.name));
        if (source === "phone" && message.video === "needs_consent") tell("Screenshots, about 3 a second. For video, press Video and tap Start on the phone, or set the phone up once over USB (npx -y @codedroid/mcp setup).");
      } else if (message.type === "ended") {
        ended = message.reason;
        live = false;
      } else if (message.type === "reconnecting") showReconnecting(message.message); else if (message.type === "mode") setMode(message.mode);
      else if (message.type === "notice") tell(message.message);
    };
    ws.onclose = (event) => {
      if (ended) return showEnded(ended);
      // No word from the daemon (it restarted, the computer slept): reopen while the cast may still be there.
      if (socketRetries-- > 0) {
        showReconnecting("Lost the connection to the daemon on this computer.");
        return void setTimeout(connect, 1000 * (5 - socketRetries));
      }
      showEnded("Lost the connection to the daemon on this computer.");
    };
    ws.onerror = () => {
      live = false;
    };
  }

  // Input: a point on the picture as parts of it, 0..1.
  const at = (event) => {
    const rect = canvas.getBoundingClientRect();
    const clamp = (value) => Math.min(1, Math.max(0, value));
    return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
  };
  let pointer = null;
  let lastMove = 0;
  let pendingMove = null;
  canvas.addEventListener("pointerdown", (event) => {
    if (!controlBox.checked || event.button !== 0 || blocked()) return;
    canvas.focus();
    canvas.setPointerCapture(event.pointerId);
    pointer = event.pointerId;
    send({ type: "touch", action: "down", ...at(event) });
    event.preventDefault();
  });
  canvas.addEventListener("pointermove", (event) => {
    if (event.pointerId !== pointer) return;
    const now = performance.now();
    if (now - lastMove < 16) { pendingMove = at(event); return; }
    lastMove = now;
    pendingMove = null;
    send({ type: "touch", action: "move", ...at(event) });
  });
  const lift = (action) => (event) => {
    if (event.pointerId !== pointer) return;
    if (pendingMove) send({ type: "touch", action: "move", ...pendingMove });
    pendingMove = null;
    pointer = null;
    send({ type: "touch", action, ...at(event) });
  };
  canvas.addEventListener("pointerup", lift("up"));
  canvas.addEventListener("pointercancel", lift("cancel"));
  // Capture lost with no pointerup (the window lost focus mid-drag): the gesture is dropped, not left open.
  canvas.addEventListener("lostpointercapture", lift("cancel"));
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  canvas.addEventListener("wheel", (event) => {
    if (!controlBox.checked || blocked()) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
    send({ type: "scroll", ...at(event), dx: (event.deltaX * scale) / rect.width, dy: (event.deltaY * scale) / rect.height });
  }, { passive: false });
  let typed = "";
  let typeTimer = null;
  const flushText = () => {
    clearTimeout(typeTimer);
    if (typed) send({ type: "text", text: typed });
    typed = "";
  };
  document.addEventListener("keydown", (event) => {
    if (!controlBox.checked || event.target === controlBox || blocked()) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Backspace" || event.key === "Enter") {
      flushText();
      send({ type: "key", key: event.key === "Enter" ? "enter" : "backspace" });
    } else if (event.key.length === 1) {
      typed += event.key;
      clearTimeout(typeTimer);
      typeTimer = setTimeout(flushText, 150);
    } else return;
    event.preventDefault();
  });
  document.addEventListener("paste", (event) => {
    if (!controlBox.checked || blocked()) return;
    const pasted = event.clipboardData.getData("text");
    if (!pasted) return;
    flushText();
    send({ type: "text", text: pasted.slice(0, 1000) });
    event.preventDefault();
  });
  for (const button of document.querySelectorAll("button[data-key]")) {
    button.addEventListener("click", () => { if (blocked()) return; flushText(); send({ type: "key", key: button.dataset.key }); });
  }
  videoButton.addEventListener("click", () => send({ type: "video" }));

  setInterval(() => {
    const now = performance.now();
    const fps = Math.round(shown / ((now - lastTick) / 1000));
    lastTick = now;
    shown = 0;
    const how = source === "adb" ? "video over adb" : mode === "h264" ? "video through CodeDroid" : "screenshots through CodeDroid";
    if (frames && live) say("Live: " + label + ", " + canvas.width + "x" + canvas.height + ", " + fps + " fps, " + how);
    // A decoder waiting for a key frame that has not come (one asked for can be lost, or not sent
    // for a still screen): ask again.
    if (mode === "h264" && decoder && decoder.state === "configured" && !haveKey && ws && ws.readyState === WebSocket.OPEN) {
      if (++keyWait >= KEY_WAIT_S) {
        keyWait = 0;
        send({ type: "sync" });
      }
    } else keyWait = 0;
  }, 1000);
  if (initialEnded) showEnded(initialEnded);
  else connect();
</script>
`;
}

const DESCRIPTION = `
Stream the phone's screen live to a page on this computer, where the person can watch you work and drive the phone themselves (click to tap, drag to swipe, scroll, type, Back, Home, Recents). Tell the user the URL the reply gives.

action: start (default) begins a cast, or returns the running one's URL; stop ends it; status says what runs, with viewers and frames. device names the phone as other tools do, or by its adb serial. max_fps (${LIMITS.maxFps.join("-")}) and max_size (longest edge in px, ${LIMITS.maxSize.join("-")}) apply to a new cast.

A phone on this computer's adb (USB debugging, Wireless debugging, an emulator) streams hardware H.264 at up to ${DEFAULTS.adb.maxFps} fps (scrcpy-server ${SCRCPY_VERSION}, Apache-2.0, downloaded once). Any other paired phone streams through CodeDroid: video at up to ${DEFAULTS.phone.maxFps} fps when the phone may capture its screen without asking (set up once over USB), else screenshots at about 3 fps; the page's Video button asks on the phone. The page keeps going when the phone leaves adb or comes back (through CodeDroid while it is off adb), so one URL lasts the whole session. Secure windows (banking apps) show black. A cast nobody watches for ${IDLE_MS / 60_000} minutes stops by itself. It is a view for people: keep reading the screen with get_screen.
`.trim();

/** How a running cast delivers its picture, in words. */
function how(cast) {
  if (cast.source === "adb") return `h264 up to ${cast.settings.maxFps} fps over adb`;
  if (cast.mode === "h264") return `video up to ${cast.settings.maxFps} fps through CodeDroid`;
  return "screenshots, about 3 fps, through CodeDroid";
}

/** What to tell the user about getting video, for a cast through CodeDroid on screenshots. */
function videoHint(cast) {
  if (cast.source !== "phone" || cast.mode === "h264") return "";
  if (cast.video === "needs_consent") {
    return "For video, press Video on the page and tap Start on the phone, or set the phone up once over USB (npx -y @codedroid/mcp setup) so it never asks.\n";
  }
  if (cast.video === "unsupported") return "This phone cannot send video.\n";
  return "";
}

/** @param {ScreencastHub} hub */
export function createScreencastTool(hub) {
  return {
    definition: {
      name: "screencast",
      title: "Live view and control of the phone",
      description: DESCRIPTION,
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["start", "stop", "status"], description: "start (default), stop, or status" },
          device: DEVICE_SCHEMA,
          max_fps: { type: "integer", minimum: LIMITS.maxFps[0], maximum: LIMITS.maxFps[1], description: `Frame rate cap for a new cast (default ${DEFAULTS.adb.maxFps} over adb, ${DEFAULTS.phone.maxFps} through CodeDroid)` },
          max_size: { type: "integer", minimum: LIMITS.maxSize[0], maximum: LIMITS.maxSize[1], description: `Longest edge in pixels for a new cast (default ${DEFAULTS.adb.maxSize})` },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async handler(args = {}) {
      const action = args.action ?? "start";
      try {
        if (action === "status") {
          const casts = hub.status();
          return text(casts.length ? { casts } : "No screencast is running.");
        }
        if (action === "stop") {
          const stopped = await hub.stop(args);
          return text(stopped ? `Stopped ${stopped === 1 ? "the screencast" : `${stopped} screencasts`}.` : "No screencast was running.");
        }
        if (action !== "start") return failure(`action is start, stop or status, not "${action}".`);
        const cast = await hub.start(args);
        return text(
          `${cast.reused ? "Already streaming" : "Streaming"} ${cast.label} (${cast.name}, ${cast.width}x${cast.height}, ${how(cast)}) at\n${cast.url}\n` +
            videoHint(cast) +
            `Open it in Chrome, Edge, Safari or Firefox on this computer; clicks, drags, scrolls and typing there drive the phone. It stops after ${IDLE_MS / 60_000} minutes with nobody watching, or with action "stop".`,
        );
      } catch (e) {
        return failure(e.message);
      }
    },
  };
}
