<p align="center">
  <img src="https://raw.githubusercontent.com/codedroid-ai/codedroid-mcp/main/assets/icon.png" width="88" alt="">
</p>

<h1 align="center">CodeDroid MCP</h1>

<p align="center">Give your coding agent a real Android phone.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@codedroid/mcp"><img src="https://img.shields.io/npm/v/@codedroid/mcp" alt="npm"></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/@codedroid/mcp" alt="license"></a>
</p>

<p align="center">
  <a href="https://www.codedroid.com/mcp">Docs</a> ·
  <a href="docs/reference.md#tools">Tools</a> ·
  <a href="docs/reference.md#skills">Skills</a> ·
  <a href="docs/reference.md#cli-reference">CLI</a> ·
  <a href="docs/reference.md#mcp-configuration">Configuration</a> ·
  <a href="docs/reference.md#troubleshooting">Troubleshooting</a> ·
  <a href="docs/reference.md#architecture">Architecture</a> ·
  <a href="https://www.codedroid.com/privacy">Privacy</a>
</p>

## Get started

```bash
npx -y @codedroid/mcp setup
```

Restart your coding agent and ask it:

> Test the changes on this branch on my phone and fix anything that breaks.

More to try, for your app, your business and your day:
[example prompts](https://www.codedroid.com/mcp/prompts).

`setup` adds CodeDroid to the coding agents on your computer, signs you in with Google and connects
your phones. A phone plugged in over USB gets the
[CodeDroid app](https://play.google.com/store/apps/details?id=com.codedroid.agent) installed and
signed in for you; any other phone needs the app from Google Play, signed in with the same Google
account. Tap **Allow** on the phone the first time your computer connects.

Requires Node.js 20+. [adb](https://developer.android.com/tools/releases/platform-tools) is optional:
it enables USB setup, logcat and instrumentation tests. If something is off, `npx -y @codedroid/mcp doctor`
says what to fix.

## What your agent gets

Your real phone, with your account and apps on it. The agent reads the screen as numbered elements,
taps, types, swipes, installs your builds and tests your app end to end. The phone does not need to be on your network
or plugged in. Works with Claude Code, Codex, Cursor, VS Code, Antigravity, Claude Desktop, Windsurf,
Zed and any other MCP client.

## Install in your client

`setup` detects your clients and does this for you. To install one client by hand:

| Client | Install |
| --- | --- |
| Claude Code | `claude plugin install codedroid --marketplace codedroid-ai/codedroid-mcp` |
| Codex | `codex plugin marketplace add codedroid-ai/codedroid-mcp && codex plugin add codedroid@codedroid` |
| Cursor | [Add to Cursor](https://cursor.com/en/install-mcp?name=codedroid&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBjb2RlZHJvaWQvbWNwIl19) |
| VS Code | [Install in VS Code](https://vscode.dev/redirect/mcp/install?name=codedroid&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40codedroid%2Fmcp%22%5D%7D) |
| Antigravity, Claude Desktop, Windsurf, Zed | `npx -y @codedroid/mcp setup --client=antigravity` (or `claude-desktop`, `windsurf`, `zed`) |
| Any MCP client | `{ "command": "npx", "args": ["-y", "@codedroid/mcp@latest"] }` |
| Hosted, nothing to install | `https://orchestrator.codedroid.com/mcp` (Streamable HTTP + OAuth). Phone tools only. |

After a manual install, sign in with `npx -y @codedroid/mcp login`. Every client on the computer
shares one local daemon, and a new release arrives on its own the next time a client starts.
Details: [MCP configuration](docs/reference.md#mcp-configuration).

## Tools

| What for | Tools |
| --- | --- |
| **See** the screen as numbered elements, or as pixels | `get_screen`, `take_screenshot`, `device_info`, `list_apps`, `notifications`, `clipboard` |
| **Act** on it: tap, type, swipe, keys, dialogs, up to 20 steps in one call | `tap`, `long_press`, `type_text`, `swipe`, `scroll_until`, `press_key`, `open_app`, `open_url`, `alert`, `dismiss_keyboard`, `wait_for`, `batch` |
| **Hand off** a whole goal to CodeDroid's on-device agent | `run_task`, `get_task`, `answer_task`, `cancel_task` |
| **Install and debug** your build: APKs, logcat, dumpsys, instrumentation tests | `install_apk`, `adb`, `codedroid_setup_phone` |
| **Record once, replay** with no model, in CI too, as a [Maestro](https://docs.maestro.dev) flow | `record_start`, `record_stop`, `run_flow` |
| **Watch and drive** the phone live in your browser | `screencast` |
| **Share phones** between agents: list them, hold one for a job | `codedroid_devices`, `codedroid_status`, `claim_device`, `release_device` |

Every action returns what changed, so the agent sees the result without a second call. Parameters
and behavior: [tool reference](docs/reference.md#tools).

The Claude Code, Codex and Antigravity plugins also install [skills](docs/reference.md#skills):
`codedroid-phone` drives the phone one checked step at a time, `test-on-device` verifies an app
change on the phone, and `app-e2e` tests an app end to end and reports with a screenshot per case.

## Privacy

Screen contents and typed text pass through `orchestrator.codedroid.com` over TLS, unless the phone
is on your computer's adb, in which case nothing leaves it. `run_task` runs on CodeDroid's servers
with OpenAI as the model provider. No analytics. The phone asks you to **Allow** each computer and
can revoke it in **Settings > Computers**. Full details: [privacy policy](https://www.codedroid.com/privacy).

## License

[MIT](LICENSE) © 2026 CodeDroid
