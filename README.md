# CodeDroid MCP

[![npm](https://img.shields.io/npm/v/@codedroid/mcp)](https://www.npmjs.com/package/@codedroid/mcp)
[![license](https://img.shields.io/npm/l/@codedroid/mcp)](LICENSE)

Give your coding agent a real Android phone. It reads the screen, taps, types, installs your builds
and tests your app end to end. Works with Claude Code, Codex, Cursor, VS Code, Antigravity and any
MCP client. The phone doesn't need to be on your network or plugged in.

## Get started

```bash
npx -y @codedroid/mcp setup
```

Then restart your coding agent and ask it to read the screen on your phone.

- `setup` adds CodeDroid to your MCP clients, signs you in with Google, and connects your phones.
- Your phone needs the [CodeDroid app](https://play.google.com/store/apps/details?id=com.codedroid.agent),
  signed in with the same Google account. `setup` installs it for you on a phone plugged in over USB.
- Tap **Allow** on the phone the first time your computer connects.
- Needs Node.js 20+. [adb](https://developer.android.com/tools/releases/platform-tools) is optional,
  for USB setup, logcat and instrumentation tests.

### Other ways to install

| Client | Install |
| --- | --- |
| Claude Code | `claude plugin install codedroid --marketplace codedroid-team/codedroid-mcp` |
| Codex | `codex plugin marketplace add codedroid-team/codedroid-mcp && codex plugin add codedroid@codedroid` |
| Cursor | [Add to Cursor](https://cursor.com/en/install-mcp?name=codedroid&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBjb2RlZHJvaWQvbWNwIl19) |
| VS Code | [Install in VS Code](https://vscode.dev/redirect/mcp/install?name=codedroid&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40codedroid%2Fmcp%22%5D%7D) |
| Antigravity, Claude Desktop, Windsurf, Zed | `npx -y @codedroid/mcp setup --client=antigravity` (or `claude-desktop`, `windsurf`, `zed`) |
| Anything else | `{ "command": "npx", "args": ["-y", "@codedroid/mcp@latest"] }` |
| Hosted, no install | `https://orchestrator.codedroid.com/mcp` (Streamable HTTP + OAuth). Phone tools only. |

Then sign in with `npx -y @codedroid/mcp login`. More: [setup command](docs/reference.md#setup-command),
[MCP configuration](docs/reference.md#mcp-configuration).

## Tools

| Tool | What it does |
| --- | --- |
| `get_screen` | Current app and screen as numbered elements, optionally with a screenshot. |
| `take_screenshot` | JPEG screenshot. |
| `tap`, `long_press` | Act on an element by node, text, resource id or content description, or at coordinates. |
| `type_text` | Type into the focused field. |
| `swipe`, `scroll_until` | Swipe, or scroll until some text is on screen. |
| `press_key` | Back, Home, Enter, Recents. |
| `alert`, `dismiss_keyboard` | Handle a dialog, hide the keyboard. |
| `wait_for` | Wait for text to appear or disappear, or for an app to open. |
| `notifications`, `clipboard` | Read the notification shade; read or set the clipboard. |
| `open_app`, `list_apps`, `open_url` | Launch an app, list installed apps, open a URL or deep link. |
| `run_task`, `get_task`, `answer_task`, `cancel_task` | Hand a multi-step goal to CodeDroid's on-device agent. |
| `codedroid_devices`, `device_info` | List phones and their status; model, Android version, lock state. |
| `claim_device`, `release_device` | Hold a phone for one job so other agents leave it alone. |
| `batch` \* | Run up to 20 screen actions in one round trip. |
| `install_apk` \* | Install an APK from this computer. |
| `adb` \* | Run adb: logcat, dumpsys, instrumentation. |
| `record_start`, `record_stop`, `run_flow` \* | Record actions as a [Maestro](https://docs.maestro.dev) flow and replay it with no model. |
| `screencast` \* | Watch and drive the phone live in a browser. |
| `codedroid_status`, `codedroid_setup_phone` \* | Diagnose connections; set up a phone over adb. |

\* Local install only, not on the hosted server. Parameters: [tool reference](docs/reference.md#tools).

## Skills

The Claude Code, Codex and Antigravity plugins also install skills:

- `codedroid-phone`: drive the phone one checked step at a time.
- `test-on-device`: build, install and verify an app change on the phone.
- `app-e2e`: test an app end to end. Writes user journeys and test cases into `e2e/`, runs them, and
  reports with a screenshot per case. Related: `app-e2e-rerun`, `app-e2e-bug`, `app-e2e-maintain`,
  `app-e2e-verify`.

## CLI

```bash
# Add to clients, sign in, connect phones
npx -y @codedroid/mcp setup

# Find and explain what's broken
npx -y @codedroid/mcp doctor

# List phones and how they're connected
npx -y @codedroid/mcp status

# Call any tool from a script
npx -y @codedroid/mcp call tap '{"text": "Sign in"}'

# Replay a Maestro flow, e.g. in CI
npx -y @codedroid/mcp flow run flow.yaml

# Live view of the phone in your browser
npx -y @codedroid/mcp screencast
```

All commands: [CLI reference](docs/reference.md#cli-reference). Environment variables:
[reference](docs/reference.md#environment-variables).

## How it works

```text
MCP client → local daemon → CodeDroid relay → CodeDroid app
                 └── adb forward ───────────→ CodeDroid app (phone on USB or emulator)
```

The daemon and the phone both connect out to the relay, so neither needs an open port. A phone on
this computer's adb is reached directly and its traffic never leaves the computer. Clients launch
`@codedroid/mcp@latest`, so updates arrive on the next restart. More:
[architecture](docs/reference.md#architecture).

## Privacy

- Screen contents, screenshots and typed text pass through `orchestrator.codedroid.com` over TLS
  unless the phone is on local adb.
- `run_task` runs on CodeDroid's servers with OpenAI as the model provider.
- No analytics. Your account keeps usage records (tool, success, duration), never arguments or
  screen contents.
- The phone asks you to **Allow** each computer and can revoke it in **Settings > Computers**.

Full details: [privacy policy](https://www.codedroid.com/privacy).

## License

[MIT](LICENSE) © 2026 CodeDroid
