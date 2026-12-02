/**
 * stdio-shim — the `codedroid-mcp` stdio entry point MCP clients launch. It
 * proxies to the shared local daemon, auto-starting it when needed, so every
 * client on this computer shares one connection to the phone.
 *
 *   IDE ── stdio ── this shim ── HTTP ── daemon ── relay ── CodeDroid on the phone
 *
 * Any number of shims (one per IDE/window) share the daemon's phone connections. A daemon that
 * restarts (an upgrade, `stop`, a crash) costs a shim its session, not its IDE: the next request
 * opens a new one, starting the daemon again if it is gone.
 */
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildProxyServer, SHIM_CLIENT_NAME } from "./proxy-core.js";
import { DEFAULT_PORT } from "./daemon.js";
import { daemonTransport } from "./daemon-transport.js";
import { checkDaemon, fetchHealth, isOwnDaemonProcess, ownToken } from "./daemon-proof.js";
import { readDaemonToken } from "./host.js";
import { VERSION } from "./version.js";

// Where clients and the CLI find the daemon, and tell this user's from whatever else answers.
export { checkDaemon, fetchHealth };

/**
 * How to end what holds [port]. The pid an unproven daemon gives is its own word, so a kill is
 * suggested only for one `ps` shows is this user's CodeDroid daemon on that port; otherwise the
 * user is told how to see what really listens there.
 */
function howToEnd(health, port) {
  return isOwnDaemonProcess(health.pid, port)
    ? `end that process (kill ${health.pid})`
    : `end what listens there (lsof -nP -iTCP:${port} -sTCP:LISTEN shows it)`;
}

/**
 * Whether [health], asked with a challenge, came from a daemon too old to answer one (0.1.29 and
 * earlier): it gave no proof at all, where a current one gives one, right or wrong.
 */
function predatesProofs(health) {
  return !("proof" in health);
}

/** Why the daemon on [port] is not used, and what to do about it. */
function unprovenDaemon(health, port) {
  // Its pid is not shown: it is only what that process says.
  const daemon = `The CodeDroid daemon on port ${port}`;
  const end = howToEnd(health, port);
  // A current daemon, and nothing to prove it against: the file went while this user's daemon held
  // its token, or this user never had one and the daemon is someone else's.
  if (!predatesProofs(health) && !ownToken()) {
    return (
      `${daemon} cannot prove it holds the token: the daemon token is missing from ~/.codedroid/daemon-token. ` +
      `If it is your own CodeDroid daemon, ${end} and reconnect to create a new token; if it is not ` +
      `(another user's, on a shared computer), use another port: --port=<n>.`
    );
  }
  const older = predatesProofs(health);
  return (
    `${daemon} ${older ? "needs an authentication upgrade: it" : ""} cannot prove it holds the token in ` +
    `~/.codedroid/daemon-token, so this client sends it nothing. If it is your own ${older ? "older " : ""}CodeDroid ` +
    `daemon, ${end} and reconnect; if it is not (another user's, on a shared computer), use another port: --port=<n>.`
  ).replace(/  +/g, " ");
}

/** Refuse a daemon that has not proven it is this user's before sending credentials or accepting its tools. */
export function assertAuthenticatedDaemon(health, port) {
  if (!health.proven) throw new Error(unprovenDaemon(health, port));
}

/**
 * Stops a running daemon and waits until it is gone. Resolves {status, port, pid}, status being
 * "stopped"; "none" when no daemon was running; "refused" when it rejected this user's token;
 * "unproven" when it cannot prove it is this user's, so it was sent nothing (unprovenDaemon); or
 * "stuck" when it accepted but is still up 5 s later.
 */
export async function stopDaemon(port = DEFAULT_PORT, { onlyPid } = {}) {
  const health = await checkDaemon(port);
  if (!health || (onlyPid && health.pid !== onlyPid)) return { status: "none", port };
  const shutdown = (token) => fetch(`http://127.0.0.1:${port}/shutdown`, {
    method: "POST",
    signal: AbortSignal.timeout(5000),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }).catch(() => null);
  // The token goes only to a daemon that proved it holds it. One too old to prove anything is
  // ended with a signal when `ps` shows it is this user's daemon on this port; one from before
  // tokens is asked without one, which gives nothing away. Anything else is told nothing.
  if (health.proven) {
    const res = await shutdown(ownToken());
    if (res?.status === 401) return { status: "refused", port, pid: health.pid };
  } else if (isOwnDaemonProcess(health.pid, port)) {
    try {
      process.kill(health.pid, "SIGTERM");
    } catch (e) {
      return { status: "unproven", port, pid: health.pid, health };
    }
  } else if (health.authentication === undefined) {
    const res = await shutdown(null);
    if (res?.status === 401) return { status: "unproven", port, pid: health.pid, health };
  } else {
    return { status: "unproven", port, pid: health.pid, health };
  }
  for (let i = 0; i < 50 && (await fetchHealth(port)); i++) await new Promise((r) => setTimeout(r, 100));
  return { status: (await fetchHealth(port)) ? "stuck" : "stopped", port, pid: health.pid };
}

/** Why a daemon did not stop, and what to do about it. */
export function notStopped({ status, port, pid, health }) {
  if (status === "unproven") return unprovenDaemon(health ?? { pid }, port);
  const daemon = `The CodeDroid daemon on port ${port}${pid ? ` (pid ${pid})` : ""}`;
  return status === "refused"
    ? `${daemon} refused to stop: it does not accept the token in ~/.codedroid/daemon-token. End that process to stop it.`
    : `${daemon} did not exit within 5 s. End that process to stop it.`;
}

/** Whether a daemon of [version] predates this client. The tools it serves are its own, not the client's. */
function isOlderDaemon(version) {
  return String(version ?? "").localeCompare(VERSION, "en", { numeric: true }) < 0;
}

/** Whether a daemon that cannot prove itself is this user's own older one, which stopDaemon ends with a signal. */
function isOwnOlderDaemon(health, port) {
  return predatesProofs(health) && isOwnDaemonProcess(health.pid, port);
}

/** Whether [status] from stopDaemon left a daemon on the port. */
export function stillRunning(status) {
  return status === "refused" || status === "stuck" || status === "unproven";
}

export async function ensureDaemonRunning(port, log, { enableAdbTool = true } = {}) {
  const existing = await checkDaemon(port);
  if (existing) {
    if (!existing.proven && !isOwnOlderDaemon(existing, port)) assertAuthenticatedDaemon(existing, port);
    if (existing.proven && existing.adbPerClient && !isOlderDaemon(existing.version)) {
      if (enableAdbTool && !existing.adbToolEnabled) {
        log(`The daemon on port ${port} was started with the adb tool off. Stop it (codedroid-mcp stop --port=${port}) and let this client restart it.`);
      }
      return;
    }
    // Clients of the older daemon lose their session, not their IDE: the next request opens a new
    // one on this daemon. onlyPid: another client may have replaced it since the check above.
    log(`Replacing the older daemon (v${existing.version}) on port ${port}.`);
    const stopped = await stopDaemon(port, { onlyPid: existing.pid });
    if (stillRunning(stopped.status)) {
      // Still there: a proven daemon is used as it is; one that never proved itself gets nothing.
      if (!existing.proven) throw new Error(notStopped(stopped));
      log(notStopped(stopped));
      return;
    }
  }

  log(`Daemon not running — starting it on port ${port}...`);
  const indexPath = fileURLToPath(new URL("./index.js", import.meta.url));
  // --adb because the daemon serves every client: this client's own choice goes with its session,
  // and an inherited CODEDROID_MCP_ADB=0 must not take adb from the others. Only `daemon --no-adb`
  // turns it off for all of them, and replacing that daemon must not turn it back on.
  const adbFlag = existing?.adbPerClient && existing.adbToolEnabled === false ? "--no-adb" : "--adb";
  const child = spawn(process.execPath, [indexPath, "daemon", `--port=${port}`, adbFlag], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    // The daemon just started, or whatever took the port first: only one that proves itself is used.
    const health = await checkDaemon(port);
    if (health) {
      assertAuthenticatedDaemon(health, port);
      log("Daemon is up.");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(
    `Could not start the CodeDroid MCP daemon on port ${port} within 20s. ` +
      `Try running it manually to see why: codedroid-mcp daemon --port=${port}`,
  );
}

/**
 * The request never reached a daemon session: the daemon no longer has it (404, or 400 from an older
 * daemon) or nothing listens on the port. Safe to send again, even a tap.
 */
export function isLostDaemonSession(e) {
  return (
    e?.code === 404 ||
    /unknown session|no valid session|session not found/i.test(e?.message ?? "") ||
    e?.cause?.code === "ECONNREFUSED"
  );
}

/**
 * Run the stdio shim until the IDE closes stdin.
 * @param {object} [options]
 * @param {number} [options.port]
 * @param {(msg: string) => void} [options.log] stderr logger
 * @param {boolean} [options.enableAdbTool] Whether this client's session gets adb.
 *   The shim never registers the tool itself: it forwards through to the daemon.
 */
export async function runStdioShim({
  port = DEFAULT_PORT,
  log = () => {},
  enableAdbTool = true,
} = {}) {
  let server;
  const connectDaemon = async () => {
    await ensureDaemonRunning(port, log, { enableAdbTool });
    const next = new Client({ name: SHIM_CLIENT_NAME, version: VERSION });
    // Pass phone/daemon notifications through to the IDE.
    next.fallbackNotificationHandler = async (notification) => {
      try {
        await server?.notification(notification);
      } catch (e) {
        /* session closing — drop */
      }
    };
    // The daemon (ours or one ensureDaemonRunning just started) wrote its token; present it on /mcp.
    // Long initialize budget: the daemon may be doing the first phone connect
    // (including the on-phone approval tap) behind this call.
    await next.connect(daemonTransport(port, readDaemonToken(), { enableAdbTool }), { timeout: 150_000 });
    return next;
  };

  let client = await connectDaemon();
  let reconnecting = null;
  /** The daemon session as proxy-core sees it: one that ends is replaced, and the request sent again. */
  const daemon = {
    getServerCapabilities: () => client.getServerCapabilities(),
    getInstructions: () => client.getInstructions(),
    async request(...args) {
      const used = client;
      // Already closed, so this request never left and is safe to send again. A client that closes
      // later rejects what is in flight, which may have reached the phone: that is never sent again.
      const neverLeft = !used.transport;
      try {
        return await used.request(...args);
      } catch (e) {
        if (!neverLeft && !isLostDaemonSession(e)) throw e;
        if (client === used && !reconnecting) {
          reconnecting = (async () => {
            log(`Daemon session lost (${e.message}) — opening a new one.`);
            // Replaced only once a new session opens, so a failed attempt leaves the next request to try again.
            client = await connectDaemon();
            used.close().catch(() => {});
          })().finally(() => {
            reconnecting = null;
          });
        }
        await reconnecting;
        return client.request(...args);
      }
    },
  };

  server = await buildProxyServer({
    getClient: async () => daemon,
    name: "codedroid",
    version: VERSION,
  });

  const stdioTransport = new StdioServerTransport();
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    // IDE closed our stdin — release the daemon session and leave cleanly.
    try {
      await client.close();
    } catch (e) {
      /* already gone */
    }
    process.exit(0);
  };
  server.onclose = shutdown;
  // The SDK's stdio transport does not close itself at EOF. Without these hooks the
  // client eventually kills the shim and its daemon session is left behind.
  process.stdin.once("end", shutdown);
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);

  await server.connect(stdioTransport);
  log(`Bridging stdio ↔ daemon on port ${port}.`);
}
