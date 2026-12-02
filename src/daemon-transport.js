import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { provenFetch } from "./daemon-proof.js";

/** Tell the daemon, on initialize, this client's working directory and its adb choice. */
export const CLIENT_CWD_HEADER = "x-codedroid-cwd";
export const CLIENT_ADB_HEADER = "x-codedroid-adb";

/** The working directory, which can be gone by the time a client starts. */
function currentDir() {
  try {
    return process.cwd();
  } catch (e) {
    return null;
  }
}

class DaemonTransport extends StreamableHTTPClientTransport {
  async close() {
    // The SDK's close() only aborts HTTP streams. DELETE is what releases the daemon's
    // session, including its proxy server, when a CLI call or stdio client is finished.
    let timer;
    try {
      await Promise.race([
        this.terminateSession(),
        new Promise((resolve) => { timer = setTimeout(resolve, 1500); }),
      ]);
    } catch {
      // The daemon may already be gone; close the local transport either way.
    } finally {
      clearTimeout(timer);
      await super.close();
    }
  }
}

/** A request owns its localhost connection: a long get_task must not hold cancel_task or
 * another session behind it in the HTTP connection pool (reproduced with Node 26's fetch).
 * MCP sessions still live across requests; only the underlying TCP connection is released.
 *
 * [token] is the running daemon's bearer token (host.js readDaemonToken); the SDK applies these
 * headers to every request on the transport — POST, the GET event stream, and the DELETE teardown.
 * Each of those goes only to a daemon that has just proven it holds the token (daemon-proof.js
 * provenFetch), so a port taken over between two requests is sent nothing.
 */
export function daemonTransport(port, token, { enableAdbTool = true } = {}) {
  if (!token) {
    throw new Error(
      `The daemon token is missing from ~/.codedroid/daemon-token. ` +
        `End the CodeDroid daemon process on port ${port}, then reconnect to create a new token.`,
    );
  }
  const headers = { Connection: "close", Authorization: `Bearer ${token}` };
  const cwd = currentDir();
  if (cwd) headers[CLIENT_CWD_HEADER] = encodeURIComponent(cwd);
  if (!enableAdbTool) headers[CLIENT_ADB_HEADER] = "off";
  return new DaemonTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers },
    fetch: provenFetch(port, token),
  });
}
