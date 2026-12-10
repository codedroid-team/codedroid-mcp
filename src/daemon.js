/**
 * daemon — ONE process on this computer that owns the links to CodeDroid on every
 * paired phone (through the CodeDroid server's relay) and serves MCP over
 * Streamable HTTP on localhost.
 *
 * The phone connection uses a WebSocket relay, or adb itself for a phone on this computer's adb
 * (local-transport.js), falling back to the relay when that fails. /mcp requires this user's daemon
 * token (a bearer token kept in ~/.codedroid). Each client chooses whether it gets the host-side adb tool.
 *
 * Every MCP client (Claude Code, Claude Desktop, Cursor, VS Code windows…)
 * connects to http://127.0.0.1:<port>/mcp and gets its own MCP session; tool
 * calls are serialized per phone, onto that phone's one connection (phones.js).
 * This replaces the old model where each client spawned its own bridge and
 * stole the phone from the previous one ("newest wins" tug-of-war).
 *
 * Endpoints:
 *   POST/GET/DELETE /mcp   Streamable HTTP MCP (per-session) — needs the daemon token
 *   POST /shutdown         stop the daemon — needs the token
 *   GET /health            {ok, version, pid, authentication, phone, phones, sessions, adbToolEnabled, adbPerClient} — unauthenticated;
 *                          with ?challenge=<64 hex>, also {proof}: that this daemon holds the token (daemon-proof.js)
 *   GET /cast/<token>/     a screencast's page and WebSocket (screencast.js) — the token in the path is its credential
 */
import http from "http";
import os from "os";
import { createHash, randomUUID, timingSafeEqual } from "crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { fetchDevices } from "./account.js";
import { createAdbTool, PHONE_SHELL } from "./adb-tool.js";
import { CLIENT_ADB_HEADER, CLIENT_CWD_HEADER } from "./daemon-transport.js";
import { describeHost, deviceKey, ensureDaemonToken, readAccount, readHosts } from "./host.js";
import { createInstallTool } from "./install-tool.js";
import { LocalPhoneTransport, LocalPhones, withLocal } from "./local-transport.js";
import { createSetupPhoneTool } from "./phone-setup.js";
import { Phones } from "./phones.js";
import { buildProxyServer, broadcastNotification } from "./proxy-core.js";
import { PhoneDeniedError, RelayPhoneTransport } from "./relay-transport.js";
import { ScreencastHub, createScreencastTool } from "./screencast.js";
import { createSessionTools } from "./session-tools.js";
import { createDevicesTool, createStatusTool } from "./status-tool.js";
import { cachedUpdate } from "./update-check.js";
import { CHALLENGE, daemonProof } from "./daemon-proof.js";
import { VERSION } from "./version.js";

export const DEFAULT_PORT = 4826;
// What clients from before proofs (0.1.29 and earlier) require to see, and still do: the token is
// sent the same way. Whether a daemon can prove it holds the token is told by its answering a
// challenge (`proof`), not by this marker, so those clients keep working with this daemon.
export const DAEMON_AUTHENTICATION = "bearer-v1";
// How often the account's phone list is read again from the server: a phone signed in since shows up.
export const ACCOUNT_REFRESH_MS = 5 * 60_000;
// The longest a start waits on the server for the account's phones before serving.
export const ACCOUNT_STARTUP_WAIT_MS = 8_000;
// How often adb is read again for phones plugged in or started since.
export const LOCAL_SCAN_MS = 10_000;
// The longest a start waits on adb for its phones before serving.
const LOCAL_STARTUP_WAIT_MS = 3_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** How long a link stays trusted after its last proven round-trip. Past
 *  this, getClient() pings before reuse (a phone app restart kills the link
 *  without any close event — see 2026-07-16 stale-connection incident). */
const LIVENESS_MAX_AGE_MS = 20_000;
const PING_TIMEOUT_MS = 5_000;
/**
 * How long a new session waits for the phone before opening without it (see proxy-core). A phone
 * that already allowed this computer connects in about a second; Codex gives a server 10 s to start.
 */
const CONNECT_WAIT_MS = 5_000;
/** In a session that opened without the phone, how long tools/list waits for it: a ping's worth. */
const LIST_WAIT_MS = 2_000;
/** Why a closed PhoneManager connects nothing: the daemon stops, or Phones dropped its pairing. */
const CLOSED_MESSAGE = "This phone's link is closed: the daemon is shutting down, or the phone was unpaired or paired again.";

/** Owns the connection to one phone: single-flight connect, exclusive
 *  tool-call queue, reconnect-on-demand after a drop. */
export class PhoneManager {
  constructor({
    transportFactory,
    log = () => {},
    livenessMaxAgeMs = LIVENESS_MAX_AGE_MS,
    pingTimeoutMs = PING_TIMEOUT_MS,
  } = {}) {
    this._transportFactory =
      transportFactory ?? (() => new RelayPhoneTransport({ log }));
    this._log = log;
    this._livenessMaxAgeMs = livenessMaxAgeMs;
    this._pingTimeoutMs = pingTimeoutMs;
    this._client = null;
    this._connectPromise = null;
    this._queueTail = Promise.resolve();
    this._closed = false;
    this._lastAliveAt = 0;
    this.state = "disconnected";
    /** Why the last connect failed, in words for the user; null once connected. */
    this.lastError = null;
    /** {id, model, server} of the phone, once connected. */
    this.device = null;
    /** Set by the daemon to fan phone notifications out to sessions. */
    this.onNotification = null;
    /** Set by the daemon: the phone (re)connected, so its tools may be new to a session. */
    this.onConnected = null;
  }

  async getClient() {
    if (this._closed) throw new Error(CLOSED_MESSAGE);
    if (this._client) {
      // A phone app restart or network flip can kill the link without any
      // close event — the cached client then looks healthy while every
      // forwarded request hangs. Verify liveness with a cheap MCP ping
      // when the link hasn't been proven alive recently.
      if (Date.now() - this._lastAliveAt <= this._livenessMaxAgeMs) return this._client;
      const alive = await this.check();
      if (alive) return alive;
    }
    if (!this._connectPromise) {
      this._connectPromise = this._connect().finally(() => {
        this._connectPromise = null;
      });
    }
    return this._connectPromise;
  }

  /** The connected client, or null; unlike getClient, never connects or pings. */
  get current() {
    return this._client;
  }

  /** Pings the link now, whatever its age: the client when the phone answers, else null with the link dropped. */
  async check() {
    const client = this._client;
    if (!client) return null;
    try {
      await client.ping({ timeout: this._pingTimeoutMs });
      this._lastAliveAt = Date.now();
      return client;
    } catch (e) {
      if (this._client !== client) return null;
      this._log("Cached phone connection is dead (ping failed) — reconnecting");
      this._client = null;
      this.state = "disconnected";
      this.lastError = `The phone stopped answering (${e.message}). Check that CodeDroid is open on it and online.`;
      await client.close().catch(() => {});
      return null;
    }
  }

  /** Every successful round-trip proves the link — cheaper than extra pings. */
  markAlive() {
    this._lastAliveAt = Date.now();
  }

  async _connect() {
    this.state = "connecting";
    this._log("Connecting to phone...");
    let transport;
    try {
      transport = await this._transportFactory();
    } catch (e) {
      this.state = "disconnected";
      this.lastError = e.message;
      throw e;
    }
    const client = new Client({ name: "codedroid-mcp-daemon", version: VERSION });
    client.fallbackNotificationHandler = async (notification) => {
      await this.onNotification?.(notification);
    };
    try {
      // Generous initialize budget: the very first connect can include a
      // human tapping Approve on the phone.
      await client.connect(transport, { timeout: 130_000 });
    } catch (e) {
      this.state = "disconnected";
      this.lastError = e.message;
      throw e;
    }
    // Closed while connecting (unpaired during the wait for Allow): nothing would ever close this link.
    if (this._closed) {
      await client.close().catch(() => {});
      throw new Error(CLOSED_MESSAGE);
    }
    client.onclose = () => {
      if (this._client === client) {
        this._client = null;
        this.state = "disconnected";
        this._log("Phone connection closed — will reconnect on next request");
      }
    };
    this._client = client;
    this._lastAliveAt = Date.now();
    this.state = "connected";
    this.lastError = null;
    this.device = transport.device ?? null;
    this._log("Phone connected");
    this.onConnected?.();
    return client;
  }

  /** Serialize work against the single physical screen. */
  runExclusive(fn) {
    const run = this._queueTail.then(fn, fn);
    // Keep the chain alive whether fn resolved or rejected.
    this._queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async close() {
    this._closed = true;
    const client = this._client;
    this._client = null;
    this.state = "disconnected";
    if (client) {
      try {
        await client.close();
      } catch (e) {
        /* already gone */
      }
    }
  }
}

/** [tool], whose calls to a phone take a hold on it that the session lets go of when it ends. */
function heldBy(session, tool) {
  return {
    ...tool,
    handler: (args, context) => {
      session.track(tool.definition.name, args?.device, context?.meta);
      return tool.handler(args, context);
    },
  };
}

function isLoopbackHost(hostHeader) {
  if (!hostHeader) return false;
  // Strip port; tolerate IPv6 brackets.
  const host = hostHeader.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function isAllowedOrigin(origin) {
  // No Origin header = a non-browser client (curl, the MCP SDK's Node fetch). A browser always
  // sends one: a real origin, or the literal "null" for an opaque origin (a sandboxed iframe, a
  // data:/file: document). Only a loopback origin is allowed; "null" is not — it would otherwise
  // let such a page reach this port.
  if (origin === undefined) return true;
  try {
    const url = new URL(origin);
    return isLoopbackHost(url.host);
  } catch (e) {
    return false;
  }
}

/** The bearer token on a request, or null. `Authorization: Bearer <token>`. */
function bearerToken(req) {
  const match = /^Bearer\s+(.+)$/i.exec((req.headers.authorization ?? "").trim());
  return match ? match[1] : null;
}

/** Whether [req] carries the daemon's token. Constant-time, so a wrong guess leaks no timing. */
function hasValidToken(req, token) {
  const got = bearerToken(req);
  if (!got || !token) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/** The working directory a client sent, or null. */
function clientCwd(req) {
  try {
    return decodeURIComponent(req.headers[CLIENT_CWD_HEADER] ?? "") || null;
  } catch (e) {
    return null;
  }
}

function jsonRpcError(res, status, id, code, message) {
  sendJson(res, status, {
    jsonrpc: "2.0",
    error: { code, message },
    id: id ?? null,
  });
}

/**
 * Start the daemon.
 *
 * @param {object} [options]
 * @param {number} [options.port]   0 = ephemeral (tests)
 * @param {string} [options.host]
 * @param {() => object[]} [options.pairings]  This computer's pairings, read on every request;
 *   host.json by default.
 * @param {(pairing: object) => Promise<import("@modelcontextprotocol/sdk/shared/transport.js").Transport> | import("@modelcontextprotocol/sdk/shared/transport.js").Transport} [options.phoneTransportFactory]
 *   A transport to the phone of [pairing]; the relay by default.
 * @param {(msg: string) => void} [options.log]
 * @param {boolean} [options.enableAdbTool]  Offer the host-side `adb` tool. A client
 *   can still decline it for its own session (daemon-transport.js). Off only when the
 *   daemon itself is started with --no-adb or CODEDROID_MCP_ADB=0 (index.js).
 * @param {string} [options.home]  Where ~/.codedroid lives; overridable for tests.
 * @param {() => Promise<object[]>} [options.accountDevices]  The account's phones from the server
 *   (account.js fetchDevices); read at start and every ACCOUNT_REFRESH_MS, and on demand by the
 *   status tools. Null when this computer is not signed in.
 * @param {number} [options.accountStartupWaitMs]  How long a start waits for the first read when the
 *   account has no phones saved (CODEDROID_TOKEN); past it the daemon serves and the read goes on.
 * @param {() => object | null} [options.update]  A newer release on npm, for codedroid_status; the cache by default.
 * @param {LocalPhones | null} [options.local]  The phones on this computer's adb, reached over adb. Off
 *   with phoneTransportFactory, which chooses every transport, or without the adb tool (--no-adb).
 * @param {boolean} [options.phoneShell]  The adb tool runs commands for a phone adb cannot reach on its
 *   `shell` tool (adb-tool.js PHONE_SHELL). Off, the phone's own `shell` is never listed either.
 * @param {ScreencastHub | null} [options.screencasts]  The live views of the phones (screencast.js); null for none.
 * @returns {Promise<{port: number, authToken: string, close: () => Promise<void>, phones: Phones}>}
 *   authToken is this user's daemon token (host.js ensureDaemonToken), which /mcp and /shutdown require.
 */
export async function startDaemon({
  port = DEFAULT_PORT,
  host = "127.0.0.1",
  pairings,
  phoneTransportFactory,
  log = () => {},
  enableAdbTool = true,
  home = os.homedir(),
  accountDevices = async () => {
    const account = readAccount({ home });
    return account ? fetchDevices(account, { home }) : null;
  },
  accountRefreshMs = ACCOUNT_REFRESH_MS,
  accountStartupWaitMs = ACCOUNT_STARTUP_WAIT_MS,
  update = () => cachedUpdate({ home }),
  local = phoneTransportFactory || !enableAdbTool ? null : new LocalPhones({ log }),
  screencasts,
  phoneShell = PHONE_SHELL,
} = {}) {
  /** Set once the port is ours (below); no request is handled before that. */
  let authToken = null;
  /**
   * The account's phones as last read from the server, with the login they were read for: a list
   * read before a logout and a login as someone else is not theirs. Null until read.
   */
  let known = null;
  const loginOf = (account) => (account ? `${account.server} ${account.refresh_token}` : null);
  const refreshAccount = async () => {
    const login = loginOf(readAccount({ home }));
    try {
      const devices = await accountDevices();
      if (devices && login) known = { login, devices };
      return devices;
    } catch (e) {
      log(`The account's phones could not be listed: ${e.message}`);
      return null;
    }
  };
  const knownDevices = () => (known && known.login === loginOf(readAccount({ home })) ? known.devices : undefined);
  // CODEDROID_TOKEN's account has no phones saved: a CI run's first call needs them read first. The
  // wait is bounded, under the stdio shim's 20 s for the daemon to come up, so a server that hangs
  // never keeps the daemon from serving; the read goes on and lands when it answers.
  const startAccount = readAccount({ home });
  if (startAccount) {
    const first = refreshAccount();
    if (!startAccount.devices.length) {
      let timer;
      await Promise.race([first, new Promise((resolve) => (timer = setTimeout(resolve, accountStartupWaitMs)))]);
      clearTimeout(timer);
    }
  }
  if (local) {
    let timer;
    await Promise.race([local.scan(), new Promise((resolve) => (timer = setTimeout(resolve, LOCAL_STARTUP_WAIT_MS)))]);
    clearTimeout(timer);
  }
  const hosts = pairings ?? (() => readHosts({ home, accountDevices: knownDevices() }));
  /**
   * This computer as a phone on adb knows it: a pairing's own host id, so its holds and a Stop are
   * the same on either path; else (an account's phone, a phone only on adb), the daemon token's hash.
   */
  const localHostId = (pairing) =>
    pairing.host_id ?? `adb:${createHash("sha256").update(String(authToken)).digest("hex").slice(0, 16)}`;
  /** Over adb when the phone is on it, else (or when that fails) through the relay. */
  const transportTo = async (pairing, phoneLog) => {
    const serial = local?.serialOf(deviceKey(pairing));
    if (serial) {
      const transport = new LocalPhoneTransport({ serial, hostId: localHostId(pairing), adb: local.adb, log: phoneLog });
      try {
        await transport.start();
        return transport;
      } catch (e) {
        // Refused on the phone (Stop, a minute ago): the relay must not get round it.
        if (pairing.local || e instanceof PhoneDeniedError) throw e;
        phoneLog(`Not over adb (${e.message}): through the relay instead`);
      }
    } else if (pairing.local) {
      throw new Error(`${describeHost(pairing)} is no longer on this computer's adb. Connect it again, or sign it in to reach it through the server.`);
    }
    return new RelayPhoneTransport({ host: () => pairing, log: phoneLog });
  };
  const phones = new Phones({
    pairings: local ? () => withLocal(hosts(), local.phones()) : hosts,
    createManager: (pairing) => {
      const phoneLog = (msg) => log(`[${describeHost(pairing)}] ${msg}`);
      return new PhoneManager({
        transportFactory: phoneTransportFactory ? () => phoneTransportFactory(pairing) : () => transportTo(pairing, phoneLog),
        log: phoneLog,
      });
    },
    listWaitMs: LIST_WAIT_MS,
  });
  /** sessionId → { transport, server, session } */
  const sessions = new Map();
  /**
   * The live views, shared by every client's viewers: scrcpy-server for a phone on adb, CodeDroid's
   * own frames over a link of the cast's own for any other. Without the adb tool, never adb.
   */
  const casts =
    screencasts === undefined
      ? new ScreencastHub({
          phones,
          adb: enableAdbTool ? local?.adb : null,
          openPhone: (pairing) => (phoneTransportFactory ? phoneTransportFactory(pairing) : transportTo(pairing, (msg) => log(`[${describeHost(pairing)} screencast] ${msg}`))),
          scanLocal: local ? () => local.scan() : null,
          log,
        })
      : screencasts;
  /** Set while the daemon itself closes its sessions: their phones stay held, as their clients come back. */
  let shuttingDown = false;
  /** Installs under way: a new session can pick one up. */
  const installJobs = new Map();
  const setupJobs = new Map();
  const flowJobs = new Map();

  phones.refreshAccount = async () => (await Promise.all([refreshAccount(), local?.scan()]))[0];
  phones.onNotification = (notification) =>
    broadcastNotification(
      [...sessions.values()].map((s) => s.server),
      notification,
    );
  phones.onConnected = () =>
    broadcastNotification(
      [...sessions.values()].map((s) => s.server),
      { method: "notifications/tools/list_changed" },
    );

  /** {proof} for a well-formed [challenge] on the port this daemon listens on, else null. */
  const proofFor = (challenge) =>
    authToken && challenge && CHALLENGE.test(challenge) && httpServer.address()
      ? { proof: daemonProof(authToken, httpServer.address().port, challenge) }
      : null;

  const httpServer = http.createServer(async (req, res) => {
    try {
      // Local-only surface: reject DNS-rebinding / cross-origin browser abuse.
      if (!isLoopbackHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
        sendJson(res, 403, { error: "Forbidden: localhost access only" });
        return;
      }

      const url = new URL(req.url, `http://${req.headers.host}`);

      // Discovery exposes no device identifiers, connection errors, or credential-file mutations.
      if (url.pathname === "/health" && req.method === "GET") {
        const { state, paired, connected } = phones.summary();
        sendJson(res, 200, {
          ok: true,
          service: "codedroid-mcp-daemon",
          version: VERSION,
          pid: process.pid,
          authentication: DAEMON_AUTHENTICATION,
          phone: state,
          phones: { paired, connected },
          sessions: sessions.size,
          adbToolEnabled: enableAdbTool,
          adbPerClient: true,
          // The answer only this user's daemon can give, so a client sends its token only here.
          ...(proofFor(url.searchParams.get("challenge")) ?? {}),
        });
        return;
      }

      // A screencast's page: its credential is the unguessable token in its path, since a browser sends no header.
      if (casts?.handleRequest(req, res, url)) return;

      // Everything past here drives the phone or the host adb tool: it needs this user's token.
      if (!hasValidToken(req, authToken)) {
        sendJson(res, 401, {
          error:
            "Unauthorized: send this user's daemon token (~/.codedroid/daemon-token) as a bearer token. " +
            "An @codedroid/mcp from before the token cannot: update it (npx -y @codedroid/mcp@latest).",
        });
        return;
      }

      if (url.pathname === "/shutdown" && req.method === "POST") {
        sendJson(res, 200, { ok: true });
        setImmediate(async () => {
          await close();
          process.exit(0);
        });
        return;
      }

      if (url.pathname !== "/mcp") {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      const sessionId = req.headers["mcp-session-id"];

      if (req.method === "POST") {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          jsonRpcError(res, 400, null, -32700, e.message);
          return;
        }

        // Existing session → route to its transport.
        if (sessionId && sessions.has(sessionId)) {
          await sessions.get(sessionId).transport.handleRequest(req, res, body);
          return;
        }

        // New session — must be an initialize request.
        if (!sessionId && isInitializeRequest(body)) {
          let server;
          // This session's own state: its screen options, its recording, its batch and flow tools.
          const session = createSessionTools({ phones, cwd: clientCwd(req), flowJobs });
          const adbTool = enableAdbTool && req.headers[CLIENT_ADB_HEADER] !== "off";
          try {
            // Phones queues each phone's calls itself and proves its links alive.
            server = await buildProxyServer({
              getClient: async () => phones,
              connect: () => phones.connect(),
              name: "codedroid (via daemon)",
              version: VERSION,
              // Executes on THIS machine (wherever the daemon runs), not the
              // phone — see adb-tool.js. The stdio shim builds its own proxy
              // server without these, so it transparently forwards their
              // calls to here rather than double-registering them.
              localTools: [
                createDevicesTool(phones),
                createStatusTool(phones, { update }),
                heldBy(session, createInstallTool({ phones, cwd: clientCwd(req), jobs: installJobs })),
                ...session.localTools,
                ...(adbTool
                  ? [createAdbTool({ cwd: clientCwd(req), phones, track: session.track, phoneShell }), createSetupPhoneTool({ jobs: setupJobs })]
                  : []),
                ...(casts ? [createScreencastTool(casts)] : []),
              ],
              // The adb tool runs the phone's shell tool itself when adb cannot reach the phone; without
              // phoneShell, Shell access is not offered at all.
              shapeTool: (definition) => (definition.name === "shell" && (adbTool || !phoneShell) ? null : session.shapeTool(definition)),
              interceptCall: session.interceptCall,
              connectWaitMs: CONNECT_WAIT_MS,
              listWaitMs: LIST_WAIT_MS,
            });
          } catch (e) {
            log(`Session init failed: ${e.message}`);
            jsonRpcError(res, 503, body.id, -32001, e.message);
            return;
          }

          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (id) => {
              sessions.set(id, { transport, server, session });
              log(`Session ${id.slice(0, 8)}… opened (${sessions.size} active)`);
            },
          });
          transport.onclose = () => {
            const id = transport.sessionId;
            if (id && sessions.delete(id)) {
              log(`Session ${id.slice(0, 8)}… closed (${sessions.size} active)`);
              // The client ended it: its agent is done with the phones it held.
              if (!shuttingDown) session.releaseHeld();
            }
          };

          await server.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }

        // 404 for a session this daemon does not have (it ended, or the daemon restarted): what
        // tells a client to initialize again. 400 when there was no session at all.
        jsonRpcError(
          res,
          sessionId ? 404 : 400,
          body?.id,
          -32000,
          sessionId
            ? "Session not found (send initialize without mcp-session-id to start one)"
            : "Bad Request: unknown session (send initialize without mcp-session-id to start one)",
        );
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        if (!sessionId || !sessions.has(sessionId)) {
          jsonRpcError(res, sessionId ? 404 : 400, null, -32000, sessionId ? "Session not found" : "Bad Request: no valid session");
          return;
        }
        await sessions.get(sessionId).transport.handleRequest(req, res);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed" });
    } catch (e) {
      log(`HTTP handler error: ${e.stack || e.message}`);
      if (!res.headersSent) {
        jsonRpcError(res, 500, null, -32603, `Internal error: ${e.message}`);
      } else {
        res.end();
      }
    }
  });

  httpServer.on("upgrade", (req, socket, head) => {
    if (casts?.handleUpgrade(req, socket, head)) return;
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, resolve);
  });
  const boundPort = httpServer.address().port;
  if (casts) casts.baseUrl = `http://${host}:${boundPort}`;
  // A loser of the port bind never creates credentials. If token setup fails, release the port
  // before rejecting startup; callers must not be left with an unusable listener they cannot close.
  try {
    authToken = ensureDaemonToken({ home });
  } catch (e) {
    await new Promise((resolve) => httpServer.close(resolve));
    throw e;
  }
  const refreshTimer = setInterval(() => {
    if (readAccount({ home })) refreshAccount();
    else known = null;
  }, accountRefreshMs);
  refreshTimer.unref?.();
  const localTimer = local && setInterval(() => local.scan(), LOCAL_SCAN_MS);
  localTimer?.unref?.();
  log(`CodeDroid MCP daemon listening on http://${host}:${boundPort}/mcp`);
  if (enableAdbTool) log("The adb tool is on: connected MCP clients can run adb commands on this machine.");
  else log("The adb tool is off for every client: this daemon was started with --no-adb or CODEDROID_MCP_ADB=0.");

  const close = async () => {
    shuttingDown = true;
    clearInterval(refreshTimer);
    clearInterval(localTimer);
    for (const { transport } of sessions.values()) {
      try {
        await transport.close();
      } catch (e) {
        /* best-effort */
      }
    }
    sessions.clear();
    await casts?.close();
    await phones.close();
    await new Promise((resolve) => httpServer.close(resolve));
  };

  return { port: boundPort, authToken, close, phones };
}
