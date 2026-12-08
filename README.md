# CodeDroid MCP

[![npm](https://img.shields.io/npm/v/@codedroid/mcp)](https://www.npmjs.com/package/@codedroid/mcp)
[![license](https://img.shields.io/npm/l/@codedroid/mcp)](LICENSE)

Give your coding agent a real Android phone. It reads the screen, taps, types, installs your builds
and tests your app end to end. Works with Claude Code, Codex, Cursor, VS Code, Antigravity and any
MCP client. The phone doesn't need to be on your network or plugged in.

[Tools](docs/reference.md#tools) · [Skills](docs/reference.md#skills) · [CLI](docs/reference.md#cli-reference) ·
[Configuration](docs/reference.md#mcp-configuration) · [Troubleshooting](docs/reference.md#troubleshooting) ·
[Architecture](docs/reference.md#architecture) · [Privacy](https://www.codedroid.com/privacy)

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
- Something off? `npx -y @codedroid/mcp doctor` says what to fix.

Things to ask once it's connected:

> Open Settings on my phone and turn on dark mode.
>
> Install the debug build, sign in with the test account and screenshot the home screen.
>
> Test the checkout flow end to end and report with a screenshot per case.

<details>
<summary>Other ways to install</summary>

| Client | Install |
| --- | --- |
| Claude Code | `claude plugin install codedroid --marketplace codedroid-team/codedroid-mcp` |
| Codex | `codex plugin marketplace add codedroid-team/codedroid-mcp && codex plugin add codedroid@codedroid` |
| Cursor | [Add to Cursor](https://cursor.com/en/install-mcp?name=codedroid&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBjb2RlZHJvaWQvbWNwIl19) |
| VS Code | [Install in VS Code](https://vscode.dev/redirect/mcp/install?name=codedroid&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40codedroid%2Fmcp%22%5D%7D) |
| Antigravity, Claude Desktop, Windsurf, Zed | `npx -y @codedroid/mcp setup --client=antigravity` (or `claude-desktop`, `windsurf`, `zed`) |
| Anything else | `{ "command": "npx", "args": ["-y", "@codedroid/mcp@latest"] }` |
| Hosted, no install | `https://orchestrator.codedroid.com/mcp` (Streamable HTTP + OAuth). Phone tools only. |

Then sign in with `npx -y @codedroid/mcp login`. Details: [MCP configuration](docs/reference.md#mcp-configuration).

</details>

## What your agent can do

| | Tools |
| --- | --- |
| **See and act** on the screen: numbered elements, screenshots, taps, typing, swipes, keys, dialogs, notifications | `get_screen`, `take_screenshot`, `tap`, `type_text`, `swipe`, `scroll_until`, `press_key`, `wait_for`, `alert`, `open_app`, `open_url`, `batch`… |
| **Hand off a goal** to CodeDroid's on-device agent and get the result back | `run_task`, `get_task`, `answer_task` |
| **Install and debug your build**: APKs, logcat, dumpsys, instrumentation tests; shell commands also reach a phone not on adb, through Shell access | `install_apk`, `adb` |
| **Record once, replay with no model**, in CI too, as a [Maestro](https://docs.maestro.dev) flow | `record_start`, `record_stop`, `run_flow` |
| **Watch and drive the phone live** in your browser | `screencast` |
| **Share phones** between agents: list them, hold one for a job | `codedroid_devices`, `claim_device`, `release_device` |

Every tool and parameter: [tool reference](docs/reference.md#tools). The Claude Code, Codex and
Antigravity plugins also add [skills](docs/reference.md#skills) that drive the phone step by step,
verify an app change on the phone, and test an app end to end.

## Privacy

Screen contents and typed text pass through `orchestrator.codedroid.com` over TLS, unless the phone
is on your computer's adb, in which case nothing leaves it. `run_task` runs on CodeDroid's servers
with OpenAI as the model provider. No analytics. The phone asks you to **Allow** each computer and
can revoke it in **Settings > Computers**. Full details: [privacy policy](https://www.codedroid.com/privacy).

## License

[MIT](LICENSE) © 2026 CodeDroid
