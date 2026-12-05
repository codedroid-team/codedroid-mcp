/**
 * daemon-proof — how a client knows the daemon on a port is this user's before it sends the
 * user's daemon token there.
 *
 * Any process can listen on 127.0.0.1, so on a computer with several users another one can take
 * the port first and answer /health as a daemon would. A client that sent it the token would hand
 * over the credential and every call after it. So the client sends a fresh challenge, and only a
 * daemon holding the same token can answer it: HMAC-SHA256 of the challenge and the port, keyed
 * with the token. The port is in it so that a squatter cannot pass the challenge on to this user's
 * daemon listening on another port and answer with its proof.
 */
import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { execFileSync } from "child_process";
import { readDaemonToken } from "./host.js";

/** A challenge as the daemon accepts one: 32 random bytes, hex. */
export const CHALLENGE = /^[0-9a-f]{64}$/;

export function newChallenge() {
  return randomBytes(32).toString("hex");
}

/** What the daemon holding [token] answers to [challenge] on [port]. */
export function daemonProof(token, port, challenge) {
  return createHmac("sha256", String(token)).update(`codedroid-daemon:${port}:${challenge}`).digest("hex");
}

/** Whether [proof] is the answer of a daemon holding [token] to [challenge] on [port]. Constant-time. */
export function isDaemonProof(token, port, challenge, proof) {
  if (!token || typeof proof !== "string") return false;
  const want = Buffer.from(daemonProof(token, port, challenge));
  const got = Buffer.from(proof);
  return got.length === want.length && timingSafeEqual(got, want);
}

/** This user's daemon token, or null when there is none or the file is not one. */
export function ownToken() {
  try {
    return readDaemonToken();
  } catch (e) {
    return null;
  }
}

/**
 * The daemon's /health on [port], or null when no CodeDroid daemon answers there. Says nothing
 * about whose daemon it is: anything listening can answer so. [challenge] asks for its proof.
 */
export async function fetchHealth(port, timeoutMs = 1500, challenge = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const query = challenge ? `?challenge=${challenge}` : "";
    const res = await fetch(`http://127.0.0.1:${port}/health${query}`, { signal: controller.signal });
    if (!res.ok) return null;
    const body = await res.json();
    return body?.service === "codedroid-mcp-daemon" ? body : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The daemon's /health on [port] with `proven`: whether it answered a fresh challenge as only a
 * daemon holding [token] (this user's) can. Null when no daemon answers. Without [token], this
 * user's token is read once the answer is in: a daemon on its first start creates the token while
 * the client waits, and a token read before asking would be missing.
 */
export async function checkDaemon(port, { token, timeoutMs = 1500 } = {}) {
  const challenge = newChallenge();
  const health = await fetchHealth(port, timeoutMs, challenge);
  if (!health) return null;
  return { ...health, proven: isDaemonProof(token === undefined ? ownToken() : token, port, challenge, health.proof) };
}

/**
 * A fetch that sends a request on to the daemon on [port] only once it has just proven it holds
 * [token]. The token rides on every request of a session, and what listens on the port can change
 * between two of them (the daemon stopped, another user took the port): each request is preceded
 * by its own proof, one loopback round trip. When nothing proves itself, nothing is sent and the
 * error is a refused connection, which the shim treats as a lost session: safe to send again, and
 * its reconnect says why (stdio-shim.js isLostDaemonSession, ensureDaemonRunning).
 */
export function provenFetch(port, token, { check = checkDaemon, send = fetch } = {}) {
  return async (url, init) => {
    const daemon = await check(port, { token });
    if (!daemon?.proven) {
      const why = daemon ? `does not prove it holds your daemon token` : `does not answer`;
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error(`The daemon on port ${port} ${why}; nothing was sent to it.`), { code: "ECONNREFUSED" }),
      });
    }
    return send(url, init);
  };
}

/**
 * Whether [pid] is a CodeDroid daemon on [port] run by this user: for a daemon too old to answer
 * the challenge, so it can be ended with a signal rather than sent the token. Read from `ps`, which
 * shows another user's process as theirs and a squatter's as whatever it is, never as this user's
 * daemon on this port (that daemon would hold the port). False where there is no `ps` (Windows).
 */
export function isOwnDaemonProcess(pid, port, { run = execFileSync, uid = process.getuid?.() } = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || uid == null) return false;
  let line;
  try {
    line = String(run("ps", ["-o", "uid=,args=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).trim();
  } catch (e) {
    return false;
  }
  const match = /^(\d+)\s+(.*)$/.exec(line);
  if (!match || Number(match[1]) !== uid) return false;
  const words = match[2].split(/\s+/);
  if (!words.includes("daemon") || !/codedroid/i.test(match[2])) return false;
  // Its port as its arguments give it: a daemon started without --port may have taken it from
  // CODEDROID_MCP_PORT, which ps does not show, so it is not known to be this one.
  return words.includes(`--port=${port}`);
}
