/**
 * cast-source — what every screencast source shares: the picture's size and mode, what a viewer
 * joining late needs before the next frame, and the viewers' listeners. A source emits:
 *
 *   ("mode", text)      the picture changes kind: "h264" (WebCodecs) or "jpeg" (whole images)
 *   ("notice", text)    something the person watching should read
 *   (packet, event)     a binary message for the page: a session packet (the size), an H.264
 *                       config or frame in scrcpy's framing (scrcpy-stream.js), or a JPEG
 *
 * ScrcpySource (screencast.js) and RelaySource (relay-cast.js) extend it.
 */
import { framePacket, sessionPacket } from "./scrcpy-stream.js";

/** Packets kept since the last key frame for a viewer joining late; past this, it waits for the next one. */
const GOP_MAX_BYTES = 8 * 1024 * 1024;

export class CastSource {
  constructor({ settings, log = () => {} }) {
    this.settings = settings;
    this.name = null;
    this.width = null;
    this.height = null;
    this.mode = "h264";
    this.frames = 0;
    this.bytes = 0;
    this.startedAt = null;
    /** Set by the hub: the stream ended, with why. */
    this.onclose = null;
    /** Ended on purpose (stop(), or the person on the phone), not lost. */
    this.stopped = false;
    this._log = log;
    this._listeners = new Set();
    this._session = null;
    this._config = null;
    this._gop = [];
    this._gopBytes = 0;
    this._lastJpeg = null;
    this._closed = false;
    this._firstFrame = null;
  }

  /** A promise start() awaits: settled by the first frame, or by the source closing first. */
  _firstFramePromise() {
    const started = new Promise((resolve, reject) => {
      this._firstFrame = { resolve, reject };
    });
    // A failure before start() awaits it rejects with nobody listening yet; start() rethrows it.
    started.catch(() => {});
    return started;
  }

  _framed() {
    this._firstFrame?.resolve();
    this._firstFrame = null;
  }

  _emit(packet, event) {
    for (const listener of this._listeners) listener(packet, event);
  }

  _setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this._config = null;
    this._gop = [];
    this._gopBytes = 0;
    this._lastJpeg = null;
    this._emit(JSON.stringify({ type: "mode", mode }), { type: "mode" });
  }

  _notice(message) {
    this._emit(JSON.stringify({ type: "notice", message }), { type: "notice" });
  }

  _setSession(width, height) {
    this.width = width;
    this.height = height;
    this._session = sessionPacket({ width, height });
    this._config = null;
    this._gop = [];
    this._gopBytes = 0;
    this._emit(this._session, { type: "session" });
  }

  /** An H.264 config or frame: {config, keyFrame, pts, data}. */
  _video(event) {
    const framed = framePacket(event);
    if (event.config) this._config = framed;
    else {
      this.frames++;
      this.bytes += event.data.length;
      if (event.keyFrame) {
        this._gop = [];
        this._gopBytes = 0;
      }
      if (this._gop.length || event.keyFrame) {
        this._gop.push(framed);
        this._gopBytes += framed.length;
        if (this._gopBytes > GOP_MAX_BYTES) {
          this._gop = [];
          this._gopBytes = 0;
        }
      }
      this._framed();
    }
    this._emit(framed, { type: "packet", config: event.config, keyFrame: event.keyFrame });
  }

  /** A whole picture, at the session's size. */
  _jpeg(data) {
    this.frames++;
    this.bytes += data.length;
    this._lastJpeg = data;
    this._framed();
    this._emit(data, { type: "jpeg" });
  }

  /**
   * What [listener] needs to show the next frame: the mode, the size, and the codec config and
   * frames since the last key frame (or the last picture). False when that holds no picture.
   */
  replay(listener) {
    listener(JSON.stringify({ type: "mode", mode: this.mode }), { type: "mode" });
    if (this._session) listener(this._session, { type: "session" });
    if (this.mode === "jpeg") {
      if (this._lastJpeg) listener(this._lastJpeg, { type: "jpeg" });
      return !!this._lastJpeg;
    }
    if (this._config) listener(this._config, { type: "packet", config: true });
    for (const framed of this._gop) listener(framed, { type: "packet", keyFrame: framed === this._gop[0] });
    return !!(this._config && this._gop.length);
  }

  /** [listener](packet, event) gets everything from now on, after replay(). Returns the function that unsubscribes. */
  subscribe(listener) {
    this.replay(listener);
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  get viewers() {
    return this._listeners.size;
  }

  stop(reason = "stopped") {
    this.stopped = true;
    this._close(reason);
  }

  /** Subclasses release their own resources, then call this. */
  _close(reason, detail = "") {
    if (this._closed) return false;
    this._closed = true;
    this._firstFrame?.reject(new Error(`${reason}${detail}`));
    this._firstFrame = null;
    this._listeners.clear();
    this.onclose?.(reason);
    return true;
  }
}
