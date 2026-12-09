# CodeDroid MCP

[![npm](https://img.shields.io/npm/v/@codedroid/mcp)](https://www.npmjs.com/package/@codedroid/mcp)
[![license](https://img.shields.io/npm/l/@codedroid/mcp)](LICENSE)

An MCP server that lets Claude Code, Codex, Antigravity, Cursor, VS Code and any other MCP client
drive a real Android phone through the
[CodeDroid](https://play.google.com/store/apps/details?id=com.codedroid.agent) app: read the
screen, tap, type, install builds, record and replay flows, and test apps end to end. The phone and
the computer don't need to share a network.

- [Requirements](#requirements)
- [Install](#install)
- [Connect a phone](#connect-a-phone)
- [Usage](#usage)
- [Tools](#tools)
- [Skills](#skills)
- [CLI](#cli)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Privacy and security](#privacy-and-security)
- [Troubleshooting](#troubleshooting)

## Requirements

- Node.js 20 or later
- An Android phone with [CodeDroid](https://play.google.com/store/apps/details?id=com.codedroid.agent) installed
- Optional: [adb](https://developer.android.com/tools/releases/platform-tools), to set up phones over
  USB, read logs and run instrumentation tests

## Install

### All clients at once

```bash
npx -y @codedroid/mcp setup
```

Three steps, each asked about first: adds CodeDroid to the clients it finds (Claude Code, Codex,
Antigravity, Cursor, VS Code, Claude Desktop, Windsurf, Zed), all at once or one by one; signs
this computer in; then sets up any phone plugged in over adb and connects to your phones one at a
time. Use `--client=cursor,vscode` to pick clients and `--yes` to answer yes to everything. See the
[setup command](docs/reference.md#setup-command).

### One client

| Client | Install |
| --- | --- |
| Claude Code | `claude plugin install codedroid --marketplace codedroid-team/codedroid-mcp` |
| Codex | `codex plugin marketplace add codedroid-team/codedroid-mcp`<br>`codex plugin add codedroid@codedroid` |
| Antigravity | `npx -y @codedroid/mcp setup --client=antigravity`, then find it under **Customizations > Installed** |
| Cursor | [Add to Cursor](https://cursor.com/en/install-mcp?name=codedroid&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBjb2RlZHJvaWQvbWNwIl19) |
| VS Code | [Install in VS Code](https://vscode.dev/redirect/mcp/install?name=codedroid&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40codedroid%2Fmcp%22%5D%7D) |
| Claude Desktop, Windsurf, Zed | `npx -y @codedroid/mcp setup --client=claude-desktop` (or `windsurf`, `zed`) |

Restart the client after installing. The Claude Code, Codex and Antigravity plugins include the
MCP server and the [skills](#skills).

### Any other MCP client

```json
{
  "mcpServers": {
    "codedroid": {
      "command": "npx",
      "args": ["-y", "@codedroid/mcp@latest"]
    }
  }
}
```

### Hosted server (no local install)

Claude.ai, Claude Desktop, Cowork, Claude Code, or any client that speaks Streamable HTTP with
OAuth can add CodeDroid by URL and sign in with Google:

```bash
claude mcp add --transport http codedroid https://orchestrator.codedroid.com/mcp
```

The hosted server has the phone tools only. Tools that run on your computer (`adb`, `install_apk`,
flows, `screencast`) need the local install.

## Connect a phone

1. Install [CodeDroid](https://play.google.com/store/apps/details?id=com.codedroid.agent) on the
   phone, sign in with Google, and turn on its accessibility service when asked.
2. Sign this computer in with the same Google account (`setup` already does this):

   ```bash
   npx -y @codedroid/mcp login
   ```

   Check that the browser page shows the code the terminal printed.
3. Tap **Allow** on the phone the first time the computer connects.

Every phone on the account is reachable, with nothing to pair. A phone on this computer's adb (USB,
Wireless debugging or an emulator) is reached directly over adb, with no sign-in. For a phone
signed in with another account, plug it in and run `npx -y @codedroid/mcp setup`.

## Usage

Ask your agent:

> Read the screen on my phone and describe what is open.

> Open Android Settings and check the Android version.

> Install this APK, launch it, sign in, and check logcat for crashes.

> Test my app end to end.

With several phones, every tool takes a `device` argument (an id or part of the model name).
Phones can be shared between agents and computers: `claim_device` holds one for a job and others see
it `in_use` until `release_device`. See [several phones](docs/reference.md#several-phones).

## Tools

**Local** tools are available with the local install; **Hosted** tools are also on the hosted server.

| Tool | Description | Available |
| --- | --- | --- |
| **Screen** | | |
| `get_screen` | Read the current app and screen as numbered elements, optionally with a screenshot. Locally also filters with `interactive_only`, `max_depth` and `diff`. | Local, Hosted |
| `take_screenshot` | Capture a JPEG screenshot. | Local, Hosted |
| `wait_for` | Wait for text to appear or disappear, or for an app to open. | Local, Hosted |
| `notifications` | Read the notification shade. | Local, Hosted |
| **Input** | | |
| `tap`, `long_press` | Act on an element by node, text, resource id or content description, or at coordinates. | Local, Hosted |
| `type_text` | Type into the focused field, optionally clearing it first or pressing Enter after. | Local, Hosted |
| `swipe` | Swipe or scroll between two points. | Local, Hosted |
| `scroll_until` | Swipe in a direction until some text is on screen. | Local, Hosted |
| `press_key` | Press Back, Home, Enter or Recents. | Local, Hosted |
| `alert` | Accept or dismiss a dialog, or tap one of its buttons by text. | Local, Hosted |
| `dismiss_keyboard` | Hide the on-screen keyboard. | Local, Hosted |
| `clipboard` | Read or set the clipboard. | Local, Hosted |
| `batch` | Run up to 20 screen tool calls in one round trip, stopping at the first failure. | Local |
| **Apps** | | |
| `open_app`, `list_apps` | Launch an app by package name, or list installed apps. | Local, Hosted |
| `open_url` | Open a web page or a deep link. | Local, Hosted |
| `install_apk` | Install an APK from this computer, with no cable or shared network. | Local |
| **Devices** | | |
| `codedroid_devices` | List phones with their id, model, link and status (`available`, `in_use`, `offline`). | Local, Hosted |
| `codedroid_status` | Connect to the phones and explain how to fix any that fail. | Local |
| `device_info` | Model, Android version, screen, lock state, CodeDroid readiness and lease. | Local, Hosted |
| `claim_device`, `release_device` | Hold a phone for one job so no other agent acts on it, then let it go. | Local, Hosted |
| `codedroid_setup_phone` | Install CodeDroid on adb-connected phones, turn on its accessibility service and sign it in. | Local |
| **Tasks** | | |
| `run_task` | Hand CodeDroid's on-device agent a multi-step goal; returns a task id. | Local, Hosted |
| `get_task`, `answer_task`, `cancel_task` | Wait for a task and read its progress, answer its question, or stop it. | Local, Hosted |
| **Flows and debugging** | | |
| `record_start`, `record_stop` | Record the session's actions as a [Maestro](https://docs.maestro.dev) flow. | Local |
| `run_flow` | Replay a Maestro flow (file or inline YAML) with no model in the loop. | Local |
| `screencast` | Stream the screen live to a browser page where you can watch and drive the phone. | Local |
| `adb` | Run adb on this computer (logcat, dumpsys, instrumentation). Off with `--no-adb`. | Local |

Full parameters and behaviour: [tool reference](docs/reference.md#tools).

## Skills

The plugins install these agent skills alongside the server.

| Skill | What it does |
| --- | --- |
| `codedroid-phone` | Drive the phone one checked step at a time. |
| `test-on-device` | Build, install and verify an Android app change on the phone. |
| `app-e2e` | Test an app end to end: explore it, write a PRD, user journeys and test cases into `e2e/`, run them on the phone, and report with a screenshot per case. Each stage is its own skill: `app-e2e-explore`, `-prd`, `-cujs`, `-testcases`, `-run`. |
| `app-e2e-verify` | Have a fresh agent review each test case for ways a broken app could still pass. |
| `app-e2e-rerun` | Rerun selected cases: by id, journey, priority, last failures, or the ones a change touches. |
| `app-e2e-bug` | Turn a bug report into a test case that reproduces it. |
| `app-e2e-maintain` | Keep test cases current as the app changes. |

## CLI

| Command | Description |
| --- | --- |
| `npx -y @codedroid/mcp setup` | Add CodeDroid to your clients, sign in, and set up phones on adb. |
| `npx -y @codedroid/mcp login` / `logout` | Sign this computer in or out of your CodeDroid account. |
| `npx -y @codedroid/mcp pair <code>` / `unpair <phone>` | Pair a phone signed in with another account; `unpair` removes it, or a phone gone from your account. |
| `npx -y @codedroid/mcp connect` / `stop` | Start or stop the local daemon. |
| `npx -y @codedroid/mcp status` | Show the phones and their links. |
| `npx -y @codedroid/mcp doctor` | Check Node, adb, sign-in, the daemon, each phone and each client, with fixes. |
| `npx -y @codedroid/mcp call <tool> [json]` | Call a tool from the terminal. |
| `npx -y @codedroid/mcp flow run <file>` | Replay a Maestro flow, from a terminal or CI ([GitHub Action](docs/reference.md#ci-replay-flows-from-github-actions)). |
| `npx -y @codedroid/mcp screencast` | Stream the phone's screen to your browser. |
| `npx -y @codedroid/mcp viewer` | Open a lightweight live view of the screen, refreshed every few seconds. |
| `npx -y @codedroid/mcp e2e report` | Write a quality report and HTML pages for an app's `e2e/` folder. |

See the [CLI reference](docs/reference.md#cli-reference).

## Configuration

| Variable | Description |
| --- | --- |
| `CODEDROID_SERIAL` | Pick an adb device when several are connected (`ANDROID_SERIAL` also works). |
| `CODEDROID_MCP_PORT` | Local daemon port. Default `4826`. |
| `CODEDROID_MCP_ADB=0` | Leave out the `adb` tool (same as `--no-adb`). |
| `CODEDROID_MCP_CLIENT` | Client name shown on the phone. |
| `CODEDROID_TOKEN` | Account token from `login --ci`, for CI. |
| `ADB` | Path to the adb executable. |
| `CODEDROID_MCP_UPDATE_CHECK=0` | Turn off the daily check for a newer release. |
| `CODEDROID_DEBUG=1` | Include stack traces in diagnostics. |

All variables: [environment variables](docs/reference.md#environment-variables).

**Updates** are automatic: every client launches `@codedroid/mcp@latest`, so a new release runs the
next time the client starts ([details](docs/reference.md#updates)).

## How it works

```text
MCP client → stdio bridge → local daemon → CodeDroid relay → CodeDroid app
                              ├── adb forward ────────────→ CodeDroid app (phone on this computer's adb)
                              └── local adb
```

All clients on a computer share one local daemon on `127.0.0.1`. The daemon and the phone each open
an outbound WebSocket to the CodeDroid relay, so neither needs an open port or a shared network. A
phone on this computer's adb is reached through `adb forward` instead and its calls never leave the
computer. See [architecture](docs/reference.md#architecture).

## Privacy and security

- **Local.** The daemon listens on `127.0.0.1` only and requires a per-user token. Credentials and
  logs stay in `~/.codedroid`. The `adb` tool's `push` and `pull` stay within your project and temp
  directories.
- **Network.** Tool calls (screen contents, screenshots, typed text, clipboard, task progress) are
  relayed over TLS through `orchestrator.codedroid.com`. Pairing sends a one-time code, the
  computer's name and its OS. Once a day the server asks npm for the newest version, sending only
  the package name.
- **Consent.** The phone asks you to **Allow** each computer once, shows when one is connected, and
  can revoke it in **CodeDroid > Settings > Computers**.
- **Usage records.** The plugin collects no analytics. Your CodeDroid account keeps usage records
  (tool name, success, error code, duration, client and versions), never tool arguments, screen
  contents or typed text.
- **`run_task`.** The instruction runs on CodeDroid's servers with OpenAI as the model provider.
  Task content is kept only as long as needed to run the task and never more than 30 days; OpenAI
  may keep it for a limited time under its own policies. Task metadata is kept while your account
  is open.

CodeDroid is not intended for users under 18. Full details: [privacy policy](https://www.codedroid.com/privacy).

## Troubleshooting

```bash
npx -y @codedroid/mcp doctor
```

Checks Node, adb, sign-in, the daemon, each phone's link and your clients, and says what to fix.
See [troubleshooting](docs/reference.md#troubleshooting) for common problems.

## License

[MIT](LICENSE) © 2026 CodeDroid
