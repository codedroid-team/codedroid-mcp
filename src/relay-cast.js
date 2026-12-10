/**
 * relay-cast — a screencast of a phone that is not on this computer's adb, from CodeDroid itself.
 *
 * The cast has a link of its own to the phone (the relay, or CodeDroid's adb link): another
 * channel, so its frames never queue with the agent's calls, and closing it ends the cast on the
 * phone. On it the phone's hidden cast tools start and steer the cast, and the phone sends each
 * frame as a `notifications/codedroid/cast` notification, which this side acknowledges so the phone
 * never has more than a window of them in flight. The phone sends H.264 from MediaProjection
 * ("video") when it may capture without asking, else screenshots ("frames", about 3 fps).
 *
 * The page's input goes to the phone's cast_input: taps and drags as whole gestures once the finger
 * lifts, scrolls as short swipes, keys and text. The phone admits it as it admits any acting call.
 * Input that waited too long behind a slow answer is dropped, not replayed on a screen that moved on.
 *
 * A link that goes quiet is pinged: one that does not answer ends the cast, so a dead link never
 * leaves the page on a frozen picture.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CastSource } from "./cast-source.js";
import { VERSION } from "./version.js";

const START_TIMEOUT_MS = 30_000;
/** The first CodeDroid release with the cast tools. */
const FIRST_CAST_VERSION = "0.1.1420";
const CALL_TIMEOUT_MS = 15_000;
/** A gesture the phone takes: at most this many points (cast_input). */
const MAX_POINTS = 200;
/** Points closer than this (in parts of the picture) to the last kept one are skipped. */
const MIN_STEP = 0.002;
/** Wheel ticks within this long become one swipe. */
const SCROLL_GATHER_MS = 120;
const SCROLL_SWIPE_MS = 250;
/** The longest swipe one scroll makes, in parts of the picture. */
const SCROLL_MAX = 0.6;
/**
 * Timings a test may shorten. staleInputMs: input that waited longer for the ones before it is
 * dropped. quietMs: a link heard nothing from for this long is pinged, given pingTimeoutMs to answer.
 */
export const RELAY_TIMING = { staleInputMs: 5_000, quietMs: 20_000, pingTimeoutMs: 15_000, checkMs: 5_000 };

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round = (value) => Math.round(value * 10_000) / 10_000;

/** {error, message, hint} from a phone tool's refusal, or its plain text. */
function refusalOf(result) {
  const text = result.content?.[0]?.text ?? "";
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed;
  } catch (e) {
    // Plain text.
  }
  return { message: text };
}

/** [points] thinned to at most MAX_POINTS, keeping the first and last. */
export function thinPoints(points) {
  if (points.length <= MAX_POINTS) return points;
  const step = (points.length - 1) / (MAX_POINTS - 1);
  return Array.from({ length: MAX_POINTS }, (_, i) => points[Math.round(i * step)]);
}

/** One scroll as a swipe from (x, y): the finger moves against the content, within the picture. */
export function scrollGesture({ x, y, dx, dy }) {
  const moveX = clamp(-dx, -SCROLL_MAX, SCROLL_MAX);
  const moveY = clamp(-dy, -SCROLL_MAX, SCROLL_MAX);
  const startX = clamp(x, 0.02 + Math.max(0, -moveX), 0.98 - Math.max(0, moveX));
  const startY = clamp(y, 0.02 + Math.max(0, -moveY), 0.98 - Math.max(0, moveY));
  return [
    [round(startX), round(startY), 0],
    [round(startX + moveX), round(startY + moveY), SCROLL_SWIPE_MS],
  ];
}

export class RelaySource extends CastSource {
  /**
   * @param {object} options
   * @param {() => Promise<import("@modelcontextprotocol/sdk/shared/transport.js").Transport>} options.open
   *   a started transport to the phone: a channel of the cast's own
   * @param {string} options.label  the phone as messages name it
   * @param {string} [options.name]  its model
   * @param {{maxFps: number, maxSize: number, bitRate: number, quality: number}} options.settings
   * @param {Partial<typeof RELAY_TIMING>} [options.timing]
   * @param {(msg: string) => void} [options.log]
   */
  constructor({ open, label, name = label, settings, timing = {}, log }) {
    super({ settings, log });
    this._timing = { ...RELAY_TIMING, ...timing };
    this.name = name;
    this.mode = "jpeg";
    this.video = null;
    this._open = open;
    this._label = label;
    this._client = null;
    this._appVersion = null;
    this._castId = null;
    this._acked = 0;
    this._ackPending = false;
    this._gesture = null;
    this._scroll = null;
    this._inputs = Promise.resolve();
    this._heardAt = Date.now();
    this._pinging = false;
    this._liveness = null;
    this._skipNoticeAt = 0;
  }

  async start() {
    const started = this._firstFramePromise();
    try {
      const transport = await this._open();
      const client = new Client({ name: "codedroid-mcp-screencast", version: VERSION });
      client.fallbackNotificationHandler = async (notification) => {
        this._heardAt = Date.now();
        return this._received(notification);
      };
      client.onclose = () => this._close(`The link to ${this._label} closed.`);
      await client.connect(transport, { timeout: START_TIMEOUT_MS });
      if (this._closed) {
        // Stopped while connecting: _close found no client to close.
        client.onclose = undefined;
        await client.close().catch(() => {});
        throw new Error("The screencast was stopped while it started.");
      }
      this._client = client;
      this._appVersion = client.getServerVersion()?.version ?? null;
      this._liveness = setInterval(() => this._checkAlive(), this._timing.checkMs);
      this._liveness.unref?.();
      const answer = await this._call("cast_start", {
        mode: "auto",
        max_size: this.settings.maxSize,
        max_fps: this.settings.maxFps,
        bit_rate: this.settings.bitRate,
        quality: this.settings.quality,
      });
      this._castId = answer.cast;
      this.video = answer.video ?? null;
      // Frames can come before the answer: then they already set the mode.
      if (!this._session) this._setMode(answer.mode === "video" ? "h264" : "jpeg");
      const timer = setTimeout(() => this._close(`${this._label} sent no frame within ${START_TIMEOUT_MS / 1000} s.`), START_TIMEOUT_MS);
      try {
        await started;
      } finally {
        clearTimeout(timer);
      }
      this.startedAt = Date.now();
      this._log(`Screencast of ${this._label} through CodeDroid: ${this.width}x${this.height}, ${this.mode === "h264" ? "video" : "screenshots"}`);
    } catch (e) {
      this._close(e.message);
      throw e;
    }
  }

  /** A phone cast tool's answer as JSON; a refusal throws its message, with what to do. */
  async _call(name, args = {}) {
    const result = await this._client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });
    this._heardAt = Date.now();
    const parsed = refusalOf(result);
    if (!result.isError) return parsed;
    if (parsed.error === "bad_args" && /No tool named/.test(parsed.message ?? "")) {
      const version = this._appVersion ? ` (${this._appVersion})` : "";
      const error = new Error(
        `CodeDroid on ${this._label}${version} is older than screencasts through CodeDroid, which need ${FIRST_CAST_VERSION} or later: ` +
          "open CodeDroid on the phone and install its update (a dev build: install a newer one), " +
          "or connect the phone to this computer's adb (USB or Wireless debugging).",
      );
      error.code = "outdated";
      error.refusal = true;
      throw error;
    }
    const error = new Error([parsed.message, parsed.hint].filter(Boolean).join(" ") || `${name} failed.`);
    error.code = parsed.error;
    /** The phone said no, as opposed to a link that failed. */
    error.refusal = true;
    throw error;
  }

  async _received(notification) {
    if (notification.method !== "notifications/codedroid/cast") return;
    const params = notification.params ?? {};
    if (this._closed || !params.cast) return;
    // The channel is this cast's alone: frames sent before cast_start's answer arrived are its.
    this._castId ??= params.cast;
    if (params.cast !== this._castId) return;
    if (Number.isInteger(params.seq)) this._ack(params.seq);
    switch (params.type) {
      case "session":
        this._setMode(params.mode === "video" ? "h264" : "jpeg");
        if (params.mode === "video") this.video = "ready";
        this._setSession(params.width, params.height);
        break;
      case "video":
        if (this.mode === "h264" && typeof params.data === "string") {
          this._video({ config: !!params.config, keyFrame: !!params.key, pts: Number(params.pts) || 0, data: Buffer.from(params.data, "base64") });
        }
        break;
      case "jpeg":
        if (this.mode === "jpeg" && typeof params.data === "string") this._jpeg(Buffer.from(params.data, "base64"));
        break;
      case "status":
        // A video asked for and not given (declined, stopped): the next ask shows the prompt again.
        if (this.video === "asking" && this.mode === "jpeg") this.video = "needs_consent";
        if (params.message) this._notice(String(params.message));
        break;
      case "ended":
        // Stop on the phone is the person there ending it; anything else (a capture that failed) is a loss.
        if (/^Stopped on the phone/i.test(params.reason ?? "")) this.stopped = true;
        this._close(params.reason ? String(params.reason) : `${this._label} ended the screencast.`);
        break;
      default:
        break;
    }
  }

  /** Acknowledges every message up to [seq], once per turn of the event loop however many came. */
  _ack(seq) {
    if (seq <= this._acked) return;
    this._acked = seq;
    if (this._ackPending) return;
    this._ackPending = true;
    setImmediate(() => {
      this._ackPending = false;
      if (this._closed || !this._client) return;
      this._client
        .notification({ method: "notifications/codedroid/cast_ack", params: { cast: this._castId, seq: this._acked } })
        .catch(() => {});
    });
  }

  /** A link quiet for quietMs is pinged; no answer, and still nothing else heard, ends the cast. */
  _checkAlive() {
    if (this._closed || !this._client || this._pinging || Date.now() - this._heardAt < this._timing.quietMs) return;
    this._pinging = true;
    const asked = Date.now();
    this._client
      .ping({ timeout: this._timing.pingTimeoutMs })
      .then(
        () => {
          this._heardAt = Date.now();
        },
        () => {
          if (this._heardAt < asked) this._close(`${this._label} stopped answering.`);
        },
      )
      .finally(() => {
        this._pinging = false;
      });
  }

  /** Asks the phone for a key frame or its last picture: a viewer joined. */
  refresh() {
    if (this._client && !this._closed) this._call("cast_sync").catch(() => {});
  }

  /** A viewer cannot decode until the next key frame: one now. */
  requestKeyFrame() {
    this.refresh();
  }

  /** The page's input, one at a time in order. Resolves null, or what to tell the person. */
  input(event) {
    const queuedAt = Date.now();
    const run = this._inputs.then(() => this._input(event, queuedAt));
    this._inputs = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async _input(event, queuedAt = Date.now()) {
    if (this._closed) return null;
    const acts = event.type === "swipe" || event.type === "key" || event.type === "text" || (event.type === "touch" && event.action === "up");
    if (acts && Date.now() - queuedAt > this._timing.staleInputMs) {
      if (event.type === "touch") this._gesture = null;
      return this._skipped();
    }
    try {
      switch (event.type) {
        case "touch":
          return await this._touch(event);
        case "scroll":
          return this._gatherScroll(event);
        case "swipe":
          await this._call("cast_input", { type: "gesture", points: event.points });
          return null;
        case "key":
          await this._call("cast_input", { type: "key", key: event.key });
          return null;
        case "text":
          await this._call("cast_input", { type: "text", text: event.text });
          return null;
        case "video": {
          const answer = await this._call("cast_video");
          this.video = answer.video ?? this.video;
          if (answer.video === "asking") return `Asked on ${this._label}: tap Start there to share the screen as video.`;
          if (answer.video === "unsupported") return `${this._label} cannot send video; it stays on screenshots.`;
          return null;
        }
        default:
          return null;
      }
    } catch (e) {
      return e.message;
    }
  }

  async _touch({ action, x, y }) {
    const now = Date.now();
    if (action === "down") {
      this._gesture = { started: now, points: [[round(x), round(y), 0]] };
      return null;
    }
    const gesture = this._gesture;
    if (!gesture) return null;
    if (action === "cancel") {
      this._gesture = null;
      return null;
    }
    const last = gesture.points[gesture.points.length - 1];
    const point = [round(x), round(y), now - gesture.started];
    if (action === "move") {
      if (Math.hypot(point[0] - last[0], point[1] - last[1]) >= MIN_STEP) gesture.points.push(point);
      return null;
    }
    if (action !== "up") return null;
    this._gesture = null;
    gesture.points.push(point);
    await this._call("cast_input", { type: "gesture", points: thinPoints(gesture.points) });
    return null;
  }

  /** What to tell the person about dropped input: once per staleInputMs, however much was dropped. */
  _skipped() {
    const now = Date.now();
    if (now - this._skipNoticeAt < this._timing.staleInputMs) return null;
    this._skipNoticeAt = now;
    return `Dropped input that waited too long: ${this._label} answers slowly.`;
  }

  /** Wheel ticks gathered for a moment, then one swipe from where the first one was. */
  _gatherScroll({ x, y, dx, dy }) {
    if (this._scroll) {
      this._scroll.dx += dx;
      this._scroll.dy += dy;
      return null;
    }
    this._scroll = { x, y, dx, dy };
    setTimeout(() => {
      const scroll = this._scroll;
      this._scroll = null;
      if (!scroll || this._closed) return;
      this.input({ type: "swipe", points: scrollGesture(scroll) });
    }, SCROLL_GATHER_MS);
    return null;
  }

  _close(reason) {
    if (!super._close(reason)) return;
    clearInterval(this._liveness);
    const client = this._client;
    this._client = null;
    if (client) {
      client.onclose = undefined;
      // Closing the channel ends the cast on the phone; cast_stop first says so at once.
      client
        .callTool({ name: "cast_stop", arguments: {} }, undefined, { timeout: 3_000 })
        .catch(() => {})
        .finally(() => client.close().catch(() => {}));
    }
  }
}
