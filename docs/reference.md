# CodeDroid MCP reference

[Back to setup](../README.md)

## Tools

The agent can interact with the phone one step at a time or use `run_task` to delegate a goal
to CodeDroid's agent. `run_task` returns a task ID. Use `get_task` to wait for completion and
read progress, or `cancel_task` to stop the task.

Every tool's parameters, as clients see them, are in [tools.md](tools.md), generated from the
tool definitions.

| Tool | Description |
| --- | --- |
| `get_screen` | Read the current app and screen as numbered accessibility elements; optionally include a screenshot. |
| `take_screenshot` | Capture a JPEG screenshot. |
| `tap`, `long_press` | Interact with an element by node, text, resource ID, content description, or screen coordinates. |
| `type_text` | Enter text in the focused field; optionally clear it first or press Enter afterward. |
| `swipe` | Swipe or scroll between screen coordinates. |
| `press_key` | Press Back, Home, Enter, or Recents. |
| `open_app`, `list_apps` | Launch an app by package name or list installed apps. |
| `wait_for` | Wait for text to appear or disappear, or for an app to open. |
| `clipboard` | Read or update the clipboard. |
| `open_url` | Open a web page or a deep link in the app that handles it. |
| `dismiss_keyboard` | Hide the on-screen keyboard. |
| `alert` | Tap a dialog's button: `action` accept or dismiss, or its `text`. |
| `scroll_until` | Swipe in a direction until `text` is on the screen. |
| `notifications` | Read the notification shade (opened, read, closed). |
| `device_info` | Inspect the device model, Android version, user, screen, lock state, CodeDroid readiness, and whether it is free (`status`, `lease`). |
| `claim_device`, `release_device` | Hold the phone for one job, so no other agent or computer acts on it, and let it go. See [Shared phones](#shared-phones-claims-and-status). |
| `run_task`, `get_task`, `answer_task`, `cancel_task` | Start a task run by CodeDroid's agent, follow it, answer its question, or cancel it. |
| `save_tests`, `save_e2e_tests` | Save UI test cases, or an e2e suite's approved phone cases, as the user's private test skills on the phone. |
| `install_apk` | Install an APK from this computer through CodeDroid's connection, with no cable or shared network. |
| `adb` | Run local adb commands against the phone attached to this computer. Turn off with `--no-adb` or `CODEDROID_MCP_ADB=0`. |
| `codedroid_devices` | List the phones (id, model, server), whether each is connected, and its status: `available`, `in_use` (who holds it) or `offline`, asked of each phone now (connecting to one with no link, for a few seconds at most). |
| `codedroid_status` | Connect to the paired phones, report each connection, and get instructions for resolving problems. |
| `batch` | Run up to 20 screen tool calls in one round trip with the phone held; stops at the first failure. |
| `record_start`, `record_stop` | Record the session's phone actions as a Maestro flow and write the YAML. See [Flows](#flows-record-and-replay). |
| `run_flow` | Replay a Maestro flow (a file or inline YAML) on the phone with no model in the loop. |
| `screencast` | Stream the phone's screen live to a page on this computer, where a person watches and drives the phone (tap, drag, scroll, type, Back, Home, Recents): hardware H.264 up to 30 fps over adb, else through CodeDroid (video up to 15 fps, or screenshots at about 3 fps). `action` start, stop or status. See [Screencast](#screencast-live-video-and-control). |
| `codedroid_setup_phone` | Set up every phone on this computer's adb at once, or the one `serial` names: install CodeDroid (only with `install` set, after the user agrees), turn on its accessibility service, and sign it in or pair with no code to type. It says each phone's outcome. A long setup answers "still working": call it again. Offered with the `adb` tool. |

`get_screen` takes three options the local bridge applies on your computer: `interactive_only`
(only the elements a person could act on, with the labels inside them), `max_depth` (cut deep
nesting) and `diff` (only what changed since the session's last read, one line when nothing did). Node numbers stay the phone's,
so a tap by node after a filtered read still lands. `batch`, the recording tools and `run_flow`
are the local bridge's; the remote server has the phone tools alone.

The `screencast` tool is the local bridge's too: its page is served on this computer.

The local bridge marks the tools of the look-act-check loop (`get_screen`, `tap`, `type_text`,
`swipe`, `press_key`, `open_app`, `wait_for`, `batch`, `codedroid_status`, `codedroid_devices`) with
`_meta: {"anthropic/alwaysLoad": true}`, so Claude Code keeps them loaded when it defers MCP tools
and finds the rest by search.

Screen interaction tools return an `after` observation with the current app, keyboard state,
screen changes, and visible elements. Phone tool errors include an error code, message, and
hint for recovery.

## Skills

The Claude Code, Codex and Antigravity plugins install these skills beside the tools. A standalone
server gets them with `npx -y @codedroid/mcp skill install` (see [MCP configuration](#mcp-configuration)).

| Skill | What it does |
| --- | --- |
| `codedroid-phone` | Drive the phone one checked step at a time: read the screen, act, confirm what changed. |
| `test-on-device` | Build, install and open an app change, drive the changed screens, check logcat, run instrumentation tests, report. |
| `app-e2e` | Test an app end to end: explore it, write a test PRD, critical user journeys and test cases into `e2e/`, run them on the phone and report with a screenshot per case. Its steps are skills of their own: `app-e2e-explore`, `app-e2e-prd`, `app-e2e-cujs`, `app-e2e-testcases`, `app-e2e-verify`, `app-e2e-run`. |
| `app-e2e-rerun` | Run some existing cases: by id, journey, feature, priority, the ones that failed last time, or the same cases on two builds. |
| `app-e2e-bug` | Turn a reported bug into a case that fails on the current build and stays as a regression test. |
| `app-e2e-maintain` | Update cases and journeys after the app changes, and list what nothing tests. |
| `large-screen-smoke` | Check an app's large-screen readiness from its manifest and source. |

The CLI checks what these skills write: see the [quality report](#quality-report-for-an-apps-e2e-folder)
for an app's e2e folder.

## Flows: record and replay

A flow is a file in [Maestro's](https://docs.maestro.dev) YAML format holding the steps of a
sequence on the phone. The agent records one while it drives (`record_start`, drive,
`record_stop` with `save_to`), and anyone replays it with no model in the loop:

```bash
npx -y @codedroid/mcp flow run e2e/flows/TC-12a.yaml
npx -y @codedroid/mcp flow run login.yaml --env=USER=ada,PASSWORD=secret --screenshots=e2e/reports/shots
```

Run it from the project: the file, nested `runFlow` files and `--screenshots` must be in the
project directory or the temp directory. It prints each step's result and exits 1 when a step
fails, with the screen's first lines at that point. A run longer than 50 s keeps waiting in the
background; the command polls until it ends.

Call `record_start` before `open_app`, so the flow starts by launching the app; a flow with no
`launchApp` starts wherever the phone is. Recording turns each successful `open_app`, `tap`, `long_press`, `type_text`, `swipe`,
`press_key`, `wait_for`, `take_screenshot`, `open_url`, `dismiss_keyboard`, `scroll_until` and `run_task` into a step; reads are not steps, and a
step that failed is not recorded. A tap by node is written as a tap by the text, resource id or
content description that node showed, and by its point only when it had none. What Maestro cannot
express (a wait for an app, the clipboard) stays in the file as a comment.

Replay supports `launchApp`, `tapOn`, `longPressOn` (by text, `id`, or `point: "x,y"` in pixels),
`inputText`, `eraseText`, `pressKey` (Enter, Home, Back, Recents), `back`, `swipe` (points or a
direction), `scroll`, `scrollUntilVisible`, `assertVisible`, `assertNotVisible` (both wait up to 7 s
like Maestro), `extendedWaitUntil`, `waitForAnimationToEnd`, `takeScreenshot`, `hideKeyboard`, `openLink`, `runFlow` (a file),
`repeat` (with `times`), `optional: true`, `${VAR}` from the flow's `env:` and `--env`, and
`codedroidTask`, a CodeDroid extension that hands CodeDroid's agent a goal. Any other command
fails the run at that step, so a pass means every step ran: a flow that skipped a command it did not
know would say "passed" about what it never checked. A flow with no `codedroidTask` runs in Maestro
on an emulator too (`maestro test <file>`).

The phone is held for the whole run or batch: another client's call waits, it does not interleave.

## Screencast: live video and control

```bash
npx -y @codedroid/mcp screencast
npx -y @codedroid/mcp screencast "Pixel 9" --max-fps=60 --open
```

Or the `screencast` tool, from any client: the agent starts it and tells you the URL. The page
plays the phone's screen in Chrome, Edge, Safari or Firefox on this computer, and drives it:
click to tap, hold to long-press, drag to swipe, the wheel to scroll, type into the focused
field (Enter and Backspace too, and pasting), and Back, Home and Recents above the picture. Untick
Control to only watch. The agent keeps reading the screen with `get_screen`.

How the picture gets here depends on the phone:

| | On this computer's adb | Through CodeDroid (any other paired phone) |
| --- | --- | --- |
| Picture | hardware H.264, up to 30 fps (`max_fps`, default 30) | video up to 15 fps when the phone may capture its screen without asking; else screenshots, about 3 fps (1 on Android 11) |
| Input | live touches, scrolls, keys and text through scrcpy's control socket | each gesture once the mouse lifts, scrolls as short swipes, keys and text, through CodeDroid's accessibility service |
| Needs | USB debugging, Wireless debugging, or an emulator | a CodeDroid with screencasts |

**Over adb**, the daemon pushes [scrcpy](https://github.com/Genymobile/scrcpy)'s server
(Apache-2.0, version pinned, downloaded once from its GitHub release into `~/.codedroid` and
checked against its hash; `CODEDROID_SCRCPY_SERVER` names a file to use instead) and runs it on
the phone, where it captures the display into the phone's hardware H.264 encoder. The daemon
relays the stream to the page's WebSocket without decoding it, so the agent's calls never wait for
it and the phone spends no screenshots on it. `device` names the phone as other tools do, or by its
adb serial, so an emulator with no CodeDroid on it works too. `max_size` (longest edge in pixels,
480-2160, default 1280) shapes a new stream; the bit rate is 4 Mbps. Input never passes CodeDroid
here, so the daemon asks the phone's CodeDroid (`device_info`) before each gesture, key or text:
another computer's hold, or a task running, refuses it on the page.

**Through CodeDroid**, the cast opens a link of its own to the phone (a second channel on the
relay), so its frames never queue with the agent's calls, and closing it ends the cast on the
phone. The phone sends H.264 from Android's screen capture when it may capture without asking;
`npx -y @codedroid/mcp setup` with the phone on USB allows that once (`appops set
com.codedroid.agent PROJECT_MEDIA allow`), and then it survives the lock screen too. Otherwise it
sends screenshots, and the page's Video button asks on the phone: someone taps Start there. The
daemon acknowledges every frame, and the phone keeps only a small window in flight, so a slow link
drops frames instead of queueing them. While a cast runs the phone shows a notification with Stop.
The page's input is the computer acting: it runs under this computer's agents' holds, and another
computer's hold refuses it, as any acting call. Input that waited over 5 s behind a slow answer is
dropped, with a notice, rather than landing late on a screen that moved on. A link the phone stops
answering (pinged after 20 s of quiet) ends the cast. The default bit rate is 2 Mbps.

When the page cannot decode (its decoder failed, or a key frame never came), it starts over from
the codec config and frames since the last key frame, which the daemon keeps for late viewers; only
with none kept does it ask the phone for a key frame (scrcpy's video reset over adb). The status
line says why a cast ended, or that the page is recovering, instead of a frozen picture at 0 fps.

One stream per phone serves every viewer. A stream nobody watches for two minutes stops by itself,
as does one stopped with `action: "stop"` or Ctrl+C in the command that started it; a stream
another client started keeps running when the command ends. Secure windows (banking apps, some
password fields) show black, as in `take_screenshot`. The page lives at
`http://127.0.0.1:<port>/cast/<token>/` on the daemon: the token is random and the daemon answers
loopback only, so nothing else on the computer or the network can watch or drive.

A cast belongs to the phone, not to the way it is reached, and its page keeps one address:

- **The stream drops** (the cable pulled, Wireless debugging lost, scrcpy-server dying, a link to
  CodeDroid dropping): the page says so over the last frame and the daemon reaches the phone again
  the best way it can, for up to a minute. A paired phone that left adb goes on through CodeDroid
  within seconds; a phone only on adb goes on when it is back.
- **The phone comes back on adb** during a cast through CodeDroid: the cast moves to adb's video
  once that runs, with no gap.
- **scrcpy-server fails to start** on a paired phone: the cast starts through CodeDroid instead.

Only a stop (`action: "stop"`, Ctrl+C, Stop on the phone, two minutes unwatched) or a phone gone for
longer than the minute ends a cast. Then the page says why, with a **Restart screencast** button
that starts the phone's stream again and moves the page onto it, with no agent in between. The
address keeps opening on that message after the stream ends, so a reload or a second tab can
restart it too.

## Live view: the viewer

```bash
npx -y @codedroid/mcp viewer
npx -y @codedroid/mcp viewer "Pixel 9" --interval=5
```

It prints a localhost URL. The page shows the phone's screen every few seconds while the tab is
visible (pause it any time), and lets you take over: click the picture to tap there, press Back,
Home or Recents, type into the focused field, or cancel a task by id. It is a client of the
daemon like the agent, so its screenshots queue with the agent's calls and never interleave with
them. The URL holds a random path, the server listens on loopback only, and a page from another
origin cannot reach it.

## Sign in: the account

```bash
npx -y @codedroid/mcp login
npx -y @codedroid/mcp logout
```

`login` signs this computer in with the Google account you use in CodeDroid: it prints a link and,
on its own line, a code, opens the link in your browser (`--no-browser` to only print it), and waits
while you check that the page shows the same code and sign in. Then it connects to the account's
phones, so each one asks to allow this computer while you are there. From then on every phone signed in to CodeDroid with that account is reached,
with nothing to pair, including phones signed in later: the daemon reads the account's phones when
it starts and every five minutes, and `codedroid_devices` and `codedroid_status` read them again
when called. `setup` runs `login` first unless `--no-login` is passed or there is no terminal to
sign in from.

The server keeps one login per computer, named after it, and the phone shows it in **Settings →
Computers** like a paired computer: tap **Allow** once when the computer first connects, and
**Remove** to end the login. `logout` ends it from the computer. Pairings made with a code stay
either way. A login unused for 30 days lapses; run `login` again.

The account is kept in `~/.codedroid/host.json` beside the pairings, readable only by your user. In
CI, set `CODEDROID_TOKEN` instead (see [CI](#ci-replay-flows-from-github-actions)).

## Manage access

Computers appear in **Settings → Computers** on the phone: those paired with a code and those
signed in with the account.

- **Remove** revokes a computer's access. Pair again to reconnect it.
- **Stop** disconnects the active computer and blocks it for one minute.
- **Allow computers to connect** turns computer access on or off.

CodeDroid displays the computer's name and a Stop button while it acts on the phone.

## Installing builds

`install_apk` sends an APK through the same connection as the other phone tools, and installs it
with Android's package installer. It resumes if the connection drops.

- The first time, turn on **Allow from this source** for CodeDroid under **Install unknown apps**.
  The phone opens that page when it is needed.
- The phone has to be unlocked. CodeDroid confirms Android's install prompt.
- When Google Play Protect offers to scan a build it has not seen, CodeDroid chooses **Install
  without scanning**, so the build is not sent to Google. Any other Play Protect message, such as a
  harmful app warning, is left for you. Answer it, then call `install_apk` again.
- It takes one `.apk`, not an App Bundle or split APKs. Make one from a bundle with
  `bundletool build-apks --mode=universal`.
- It needs a version of the CodeDroid app that has this tool.

## adb setup

The `adb` tool requires [Android platform-tools](https://developer.android.com/tools/releases/platform-tools)
on your computer and a USB or wireless debugging connection to your phone.

For USB, enable **USB debugging** in the phone's Developer options, connect the cable, and
accept the debugging prompt on the phone. Run `adb devices` to check the connection.
For wireless debugging, see [troubleshooting](#troubleshooting).

Because it runs commands on your computer:

- It is marked destructive, so clients that honor that ask before running it.
- Relative paths start from the client's working directory. A client started in your home directory
  or above it has no project directory, and must use absolute paths.
- `push`, `pull`, `bugreport`, `backup`, `restore`, and `save_to` only use local files in the project
  or temp directory. `install` takes any path.
- `-H`, `-P`, `-L`, `-a`, `keygen`, `ppp`, `server`, `nodaemon`, `fork-server`, `start-server`,
  `kill-server`, `attach`, `detach`, and `sync` are refused.

What it adds to plain adb:

- `device` runs the command on a paired phone, found by its model in `adb devices -l`. With two of
  one model, pass `-s <serial>`.
- `save_to` writes a command's raw output to a file in the project or temp directory, such as
  `exec-out screencap -p` or a full `logcat -d`, up to 100 MB. Without it, binary output is refused
  rather than returned damaged.
- `logcat` output over the 20,000-character limit keeps its newest lines. Other output keeps its start.
- `shell am instrument -r` returns a summary: counts, and each failure's stack. A crash, a timeout,
  or a run with no tests is an error, even though `am` exits 0.

To turn it off for a client, add `CODEDROID_MCP_ADB=0` to the CodeDroid MCP server's environment in
the client's MCP settings (or `--no-adb` to its arguments). To turn it off for every client, run
`npx -y @codedroid/mcp stop`, then start the daemon yourself with `npx -y @codedroid/mcp daemon --no-adb`.

## MCP configuration

Use these options when you want the MCP server without a plugin or extension. Configure one
installation method per client to avoid registering the tools twice.

### Remote server (Claude.ai, Claude Desktop, Cowork, Claude Code)

CodeDroid's server is also an MCP server, at `https://orchestrator.codedroid.com/mcp`
(Streamable HTTP, OAuth). Any client that speaks Streamable HTTP with OAuth can add it by URL;
in Claude Code:

```bash
claude mcp add --transport http codedroid https://orchestrator.codedroid.com/mcp
```

Signing in with the Google account you use in the CodeDroid app replaces pairing: the server
reaches every phone on the account, and the phone asks you to **Allow** the client the first
time. The phone tools and `codedroid_devices` are there; `adb`, `install_apk`, `codedroid_status`
and `codedroid_setup_phone` run on your computer and are not. Revoke a client from
**CodeDroid > Settings > Computers** on the phone.

Claude's plugin directory lists **CodeDroid** from `claude-plugin/` in this repository, a plugin for
testing your own app. It declares `https://orchestrator.codedroid.com/mcp/test`, the same server
scoped by the phone: no `run_task`, `get_task`, `answer_task`, `cancel_task`, `clipboard` or
`notifications`, and the screen tools read and act only while a debuggable app, or a permission
prompt, installer screen or system dialog, is in front (`out_of_scope` otherwise). Its skills are `codedroid-phone` and
`test-on-device`, made from `skills/` by `scripts/sync-claude-plugin.mjs`, which drops the passages
between `<!-- directory:omit -->` and `<!-- /directory:omit -->`. The directory checks every commit
to `main` that changes it, so a merge is a resubmission.

### Setup command

```bash
npx -y @codedroid/mcp setup
npx -y @codedroid/mcp setup --client=cursor,vscode --yes
npx -y @codedroid/mcp setup ABCD-EFGH
```

`setup` walks through three numbered steps in the terminal, asking before each change, with
colors when stdout is a terminal (`NO_COLOR` turns them off, `FORCE_COLOR` on). `--yes`, or no
terminal, answers every question with yes and prints the same text with no colors, for scripts.
Each wait (looking for phones, the browser sign-in, setting a phone up, connecting) is one spinner
line, cut to the terminal's width and gone when the wait is over; a script gets a plain line instead.

**1. Coding clients.** It lists the supported clients it finds and asks: add CodeDroid to all of
them, choose one by one (a yes/no per client), or stop setup (confirmed first; nothing has
changed yet). Each client's outcome gets a line:

| Client | `--client` | What `setup` does |
| --- | --- | --- |
| Claude Code | `claude-code` | Installs the plugin with `claude plugin install` |
| Codex | `codex` | Installs the plugin with `codex plugin add` |
| Antigravity | `antigravity` | Copies the plugin to `~/.gemini/config/plugins/codedroid`, and removes the `codedroid` server earlier releases added to `~/.gemini/config/mcp_config.json` |
| Cursor | `cursor` | Adds the server to `~/.cursor/mcp.json` |
| VS Code | `vscode` | Adds the server to the user `mcp.json` |
| Claude Desktop | `claude-desktop` | Adds the server to `claude_desktop_config.json` |
| Windsurf | `windsurf` | Adds the server to `~/.codeium/windsurf/mcp_config.json` |
| Zed | `zed` | Adds the server under `context_servers` in Zed's `settings.json` |

Config files get `npx -y @codedroid/mcp@latest`, like the plugins, so a new release arrives with
the client's next start (see [updates](#updates)). Running `setup` again keeps the entry's other
settings, such as `env`; in Claude Code it also turns on auto-update for the `codedroid`
marketplace, which Claude Code leaves off for a marketplace that is not Anthropic's, unless you
have set it yourself under **Marketplaces** in `/plugin`. `setup` leaves a
client alone when it already has a `codedroid` server from somewhere else. It keeps a config's
comments and formatting, and never rewrites a config file it can't parse. `--client` sets up only the listed clients,
even ones it didn't detect. With a pairing code, `setup` also pairs, like `pair`.

**2. Your account.** Signed in already, it says as whom. Otherwise it offers to sign this computer
in ([the account](#sign-in-the-account)), unless `--no-login` is passed or there is no terminal.

**3. Phones.** First the phones on adb (USB or Wireless debugging), each listed with its model,
serial and whether CodeDroid is on it, and each asked about (`Set up Pixel 8, installing CodeDroid
on it?`); outside a terminal all are set up, and CodeDroid installed only with `--yes`. Each one
goes this way:

1. Installs CodeDroid from get.codedroid.com if it is missing, and checks the download against the
   published SHA-256.
2. Turns on CodeDroid's accessibility service, keyboard and permissions over adb, as the USB
   install on get.codedroid.com does. Android's restricted settings don't apply to this.
3. Signs the phone in. Signed in on the computer, it asks the server for a one-time code and hands
   it to CodeDroid over adb, readable only by adb and the app itself, so the phone is signed in as
   your account with no Google sign-in on it: an emulator or a CI phone needs no account of its
   own. A phone signed in by this computer allows the account's computers without asking (a switch
   in **Settings → Computers**, off again at sign-out). Otherwise it waits up to five minutes for you
   to sign in on the phone.
4. Reaches the phone. On your account, there is nothing to pair: `setup` waits for the phone to
   register and connects. A phone signed in as another account, or an older CodeDroid, is paired
   instead: CodeDroid hands adb a pairing code, so you don't type one.

Phones are set up side by side, downloading CodeDroid once for all of them, and each is named in
what it says, with its serial when another device is the same model. A device it can't set up (an
unaccepted USB debugging prompt, offline) is reported with what to do. `CODEDROID_SERIAL` sets up
the one device it names.

Then it lists every phone this computer reaches, the account's and the paired ones, one line per
phone: online first, then the ones offline (with when the server last saw them, once it says), with
a short id. A phone set up again (reinstalled, reset) registers under a new id, so the entries an
earlier install left behind are folded under the phone that is online now.
It asks about each phone in turn, `Connect to Pixel 8?`, and connects to one phone at a time,
which is when a phone asks, the first time, whether to allow this computer: the spinner names the
phone and says to tap **Allow**, then gives way to whether it connected. An offline phone is asked about with no as
the default; yes waits for it to come online. At the end it offers to forget the older USB
pairings; the older entries on the account stay there, harmless. With `--yes`, or outside a
terminal, every phone is connected to. Signed in with no phone on the account yet, it waits up to
ten minutes in a terminal for one to come online (CodeDroid installed and signed in on it) and
connects to it.

**Next steps.** It ends with what is left to do, numbered: restart the clients it changed, fix
what it said, sign in or install CodeDroid on a phone, then prompts to try with the coding agent
and where to go from them (`/app-e2e`, `screencast`, `doctor`). `setup` exits with 1 when a client
could not be set up, a phone on adb isn't set up (signed out, declined outside a terminal, failed,
or a device it couldn't use), or no phone connected.

### Quality report for an app's e2e folder

```bash
npx -y @codedroid/mcp e2e report [dir] [--check]
```

Run it in an app's repo after writing the `app-e2e` documents. It reads `dir` (default `./e2e`:
`INVENTORY.md`, `PRD.md`, `CUJs.md`, `TESTCASES.md` and one report, below) and
writes `QUALITY.md`, `quality.json` and the HTML pages (`PRD.html`, `CUJs.html`, `TESTCASES.html`,
`QUALITY.html`, and a `REPORT.html` beside the report in use) into that folder, overwriting earlier
copies on every run and deleting nothing. Commit them with the Markdown. It writes each file under a
temp name beside it, then renames it into place, and never changes a file outside the folder. It
prints the counts, then, when there is a report, its results (`Last report reports/<date>/REPORT.md:
52 passed, 6 failed, 3 not run; 38 of 45 requirements passing.`), each problem it found in the
documents as `file:line: message`, and the path of `QUALITY.html`. It needs Node 20 or later, and no phone, daemon or network.
`REPORT.html` embeds each screenshot beside the report, so it is about one and a third times the
size of those screenshots together.

The report in use is the newest folder named exactly `YYYY-MM-DD` (zero-padded, compared as dates)
under `reports/`: the full run. The partial runs the skills write beside it (`<date>-bug-<case>`,
`<date>-maintain`, `<date>-smoke`) are not used, so "exercised" and "passing" come from the full
run. A control is exercised when a runnable case covering it has a `pass` or `fail` row in that
report, and passing when at least one such case passed and none failed; a `not run` row neither
helps nor hurts. In a feature's or journey's row only its own cases (those on the feature's
requirements; the journey's numbered cases) can fail a control, so a failure in another journey does
not mark a journey whose cases all passed. A requirement passes when a runnable case on it or on one
of its failure lines passed and none failed. Only when no folder has that exact name does the last folder by name stand in. A
folder shaped like a date but not zero-padded (`2026-11-9`) or not a calendar date (`2026-13-45`)
is a problem and is not used, and so is a newer dated folder with no `REPORT.md`. Only the first table whose columns
start with `Case` and `Result` is read; a second one is a problem. `QUALITY.md` and
`QUALITY.html` say which report their numbers come from.

It never reads through a link: a source file, a `reports` folder, a report folder or a report that
is a symbolic link, or leads outside the folder, is a problem and is not read, and so is a source
that is not a regular file. `quality.json` lists
its sources as the name under the folder and a sha256, with no path, so the same folder gives the
same file wherever it is run from.

The four documents are written in that order. One that is missing while no later one exists is not
written yet, not a problem: the command names it (`Not written yet: PRD.md, CUJs.md, TESTCASES.md.
Next: PRD.md.`) and its page says so. One missing before a document that exists is a problem.

With `--check` it writes nothing and prints `stale: <file>` for every page that is missing, is a
link or not a regular file, or was built from older documents (and for a missing `QUALITY.md` or
`quality.json`).

It also reads two lines the skills teach. In `PRD.md`, `- Non-goal: C40, C41 · reason` sets
capabilities aside: they leave "not in any feature", the percentages count the capabilities in
scope, and the quality pages list them with the reason. A requirement with no control in the
inventory writes `Caps: none`; `Fails:` is either failure items (`- R<n>.f<m> · text`, each starting with its own
requirement's id) below it or `none in source`; any other list item under `Fails:` is a problem. A
`Gap:` or `Non-goal:` line starts at the beginning of the line, with `-` or `*`. In `INVENTORY.md` a
`Source` written `path:line` or `path:from-to` is checked against the repo holding the folder (its
parent) when the path's first folder is there: a file that is not there, or a line past its end, is a
problem. A heading of any
level ends a block, and a feature, journey, case or screen heading at the wrong level is a problem.

In `TESTCASES.md`, `- Gap: <ref> · reason` acknowledges something no case covers. `<ref>` is a
requirement (`R4`), a failure line (`R1.f2`), a feature with no deep case (`F1 deep`) or a
requirement with a case but none deep enough for its Proof (`R3 depth`). A `Covers:` entry with no
brackets counts every control in that requirement's `Caps:`, also when the entry is a failure id
(`R1.f2`); write the controls in brackets (`R1.f2 (C4)`) to count fewer. A gap is never counted as
covered; the quality pages list it under "Acknowledged gaps". A case with `Type: setup` needs only
its `Run mode:` line and is counted apart. Every case has a `Feature:` line (`Feature: all` for a
setup case), and every case but a setup case an `Expected:` line, a `Preconditions:` line (`Start:`
is its old name; an empty one needs a list right under it), a `Changes:` line (`none`, `view`,
`data` or `unsure`), a `Fail if:` line and an `Inconclusive if:` line; `Baseline:` is optional. A
`data` or `unsure` case has a `Cleanup:` and a `Cleanup check:` line, a `none` case has no
`Cleanup:`, and a `Cleanup check:` needs a `Cleanup:`. A numbered case (`TC-12a`) is for
the journey of that number, which must be in `CUJs.md`, and its `Feature:` is that journey's feature;
a bug case `TC-B<n>` is for none. A manual case or journey has a `Why manual:` line with a reason. A
line right under `Covers:` that is indented or starts with `R<n>` is a wrapped `Covers:` line: a
problem, since only the first line is read. Tier counts on the quality pages count runnable cases
only; a journey's row says how many of its cases are manual. A line `Retired: <date> - <why>` in a case or journey retires it: it keeps its id, may
point at what no longer exists, and counts for nothing (it appears on its page under "Retired", and
quality gains `cases.retired` and `cujs.retired`). Only a runnable case (phone or task) counts as covering
something or as a deep case.

"Left open" is what has no runnable case that settles it and no Gap line: P0 features with no deep case, requirements
with no runnable case, requirements too shallow for their Proof, and failure lines under a P0 or P1
feature. When there are any, the command prints `N left open: see
<dir>/QUALITY.md`; the full "Left open" and "Acknowledged gaps" lists are in that Markdown file
(and in `QUALITY.html`), and so is the full problem list that the line `and M more: see
<dir>/QUALITY.md` points to. Open items are not problems and do not change the exit code.

After the headline the command prints `N of M cases not approved by the verifier (K not judged yet): see
<dir>/QUALITY.md` when any judged case is not approved (N counts every case that is not approved, K those the
verifier has not judged; the bracket is left out when K is 0), or `No case has been judged by the verifier yet.`
when no case has any verdict. These lines do not change the exit code. `QUALITY.md`'s Verifier
section ends with `Approved on the first attempt: A. After a repair: B. Not approved: C.`, where "first
attempt" is counted per cycle (an approval after a `reopen` on the first new attempt counts), followed by
`Unreadable rows superseded by a later verdict: N.` when there are any.

Exit codes: 0 when all is well, 1 when the documents have problems, 2 for a usage error (an
unknown flag too), a folder that does not exist or holds none of the four documents, a source it
cannot read, or a file it cannot write. With `--check`: 0 when every page is current, 1 when a page
is stale or missing, 2 as above. It refuses to write through a link, into a folder that leads
outside, or over anything that is not a regular file (a folder, a named pipe), with exit 2, and
writes nothing then. Outputs are written to temporary names first and then renamed one after
another, so a failure during the renames can leave some outputs new: the message names the file. With more than 20 problems it prints a count per kind and the first 20; the pages list all.

### Record the verifier's verdicts

```bash
npx -y @codedroid/mcp e2e verdicts --due [dir]
npx -y @codedroid/mcp e2e verdicts <file> [dir]
```

The `app-e2e-verify` skill has a fresh agent judge each case and runs these commands around it.

`--due` writes nothing. It prints one line per feature that has cases due for judging, the feature id
and then each due case as `<id>@<code>` in document order (`F2: TC-02a@184125525faa839e
TC-02b@8629b9ce8edaa8a4`), or `No case is due for judging.`, and exits 0. A case is due when it is
`unverified`, `stale`, `invalid` or `repair` and its current cycle has attempts left, or when its
latest row is a `reopen`; never when it is `approved`, a `question` or `unresolved`, and never a
setup or retired case. A case whose cycle used three attempts waits for the user whatever its status.
A `question` is answered by writing the user's answer into the PRD requirement it concerns, which
makes the case stale and `--due` lists it; if the question was the case's third attempt, the answer
is also the user's word to give it another go: record a `reopen` for it with the answer as the
reason, and then `--due` lists it.
The code is the first 16 hex characters of the sha256 of the judged text: the case's block, the PRD
blocks of the requirements it covers, and the INVENTORY row of each control it covers (the bracketed
controls, or the requirement's `Caps:` for a `Covers:` entry without brackets). Line ends and
trailing spaces do not count.

`<file>` is the verifier's output: UTF-8 JSON Lines (a byte order mark is skipped), one object per
judged case, each with exactly the string fields `id`, `verdict` (`approved`, `repair`, `question`
or `reopen`), `by`, `reason` and `text`, the code `--due` gave for that case. The code ties the
verdict to the text that was judged. For a verdict, `by` is `independent` (a fresh agent) or `same`
(the agent that wrote the cases). `reopen` is the user's: written only when the user says to give a
case more attempts, as `{"id": "TC-3a", "verdict": "reopen", "by": "user", "reason": "<what the user
said>"}`; it judges nothing, so it needs no `text` and one given is ignored. Blank lines are
skipped; the file may live anywhere and is only read. The command checks every line against one
read of `dir` (default `./e2e`) and, only if all are valid, appends one row per line to `VERIFY.md`,
creating it with its header if needed. It stamps the attempt (the next in the case's current cycle;
a `reopen` row is `0`), the case's code and today's local date. A reason's line breaks become one
space and `|` is written `\|`. Existing lines are never rewritten, and nothing is written through a
link, outside `dir`, or over a `VERIFY.md` that is not a regular file (a folder, a named pipe).

Recording holds a per-folder `.VERIFY.lock` directory from the initial read through readback or
rollback. Another writer exits 2 without recording anything; retry after the active writer finishes.
A crashed writer may leave the lock: remove it only after confirming no writer is running.

A row the reader cannot trust marks its case `invalid` and is a problem in `e2e report`: one it
cannot parse, one whose attempt does not follow its cycle, or one whose date is not a calendar date.
Such a row still takes one attempt of the case's cycle. A new verdict recorded for the case
supersedes the row: it is then no longer a problem, the case's verdict history shows it as `row at
VERIFY.md line N could not be read (superseded)`, and `QUALITY.md` counts it. A case id defined
twice in `TESTCASES.md` makes every case with that id `invalid`. A row that names no current judged
case stays a problem.

On success it prints one line per verdict (`TC-12a: repair (attempt 1 of 3)`, `TC-12a: reopened`)
and a reminder to run `e2e report`, and exits 0. Exit 2 means nothing was recorded; there are two
kinds of refusal. Faults in the verdicts, one `<file>:<line>: <message>` each: invalid JSON, a
missing, extra or non-string field, an id that is not a current judged case, a verdict outside the
list, `by` other than `user` on a `reopen` or other than `independent` or `same` on a verdict, an
empty reason or one that is not well-formed Unicode, a `text` that is not 16 hex characters, a
`text` that is not the case's current code (`TC-1a changed since it was judged (or the text code is
wrong): judge it again`: the case goes to a verifier again), a verdict that repeats the case's
latest row (`TC-1a: this verdict is already recorded`), an id twice, a fourth verdict in a cycle
(only `reopen`, on the user's word, allows more), or `reopen` for a case whose current cycle does
not yet hold three attempts (`reopen` is allowed once it does, even if the case text has changed
since). One line otherwise: `the documents have problems: run "e2e report" and fix them first` for
problems in `TESTCASES.md` or `PRD.md` (fix them, then record again; `--due` refuses the same way),
a usage error (an unknown flag too), a missing file or folder, a file or folder in it that cannot be read (`Cannot read reports/2026-01-01: EACCES`; `--due` too), a file with no verdicts, a `VERIFY.md` with no table or one that ends
inside an unclosed code fence, or a write failure. If the rows it appended do not read back, it
restores `VERIFY.md` to its previous bytes (or removes it if this run created it) and says `nothing
was recorded`. It needs no phone, daemon or network.

`VERIFY.md` is bookkeeping for honest agents, not an access-control boundary: anyone who edits it by hand can forge a
row, so review it like any other file in a pull request.

### Record what a step cost

```bash
npx -y @codedroid/mcp e2e usage start <step> [dir]
npx -y @codedroid/mcp e2e usage stop [dir]
```

The app-e2e skills run these around each step (`explore`, `prd`, `cujs`, `testcases`, `verify`,
`run`, `rerun`). `start` writes `<dir>/.usage-run.json` with the step, the time and the Claude Code
session from `CLAUDE_CODE_SESSION_ID`; a second `start` replaces an unfinished run and says so.
`stop` reads that session's transcript and its subagents' under `$CLAUDE_CONFIG_DIR` (default
`~/.claude`) `projects/*/<session>.jsonl` and every `.jsonl` under `<session>/subagents/` (workflow
agents included; plus any subagent the
session names whose transcript sits under another session's folder), keeps the entries timed between
start and stop, counts each API response once (by `requestId`, from its last entry), and saves one record.
A response that made several model calls (`usage.iterations`) is counted call by call, so an
advisor call is billed at its own model's prices. The record has
`step`, `started`, `ended`, `wall_s`, `session`, `tokens` (`input`, `output`, `cache_read`,
`cache_write`), `models` (per model, with the 5-minute and 1-hour cache writes split and `usd`),
`usd_estimate`, `tool_calls` (`total`, `codedroid`, `by_tool`; a call the client refused with "No
such tool available" is not counted) and `prices_as_of`. The dollars are an
estimate at Anthropic's list prices for the models in its table; a model not in it makes
`usd_estimate` null and adds a `note`. Without a session or transcript (another client), the record
has the time only, null token fields and a `note`. Credits a CodeDroid task spends on the phone are
not counted.

Claude Code writes a response to the transcript only after its tool calls return, so the response
that runs `stop` is not there yet: `stop` marks its record `"pending": true`. The next `e2e report`
(not `--check`) counts each pending record's window again, in `usage.jsonl` and every
`reports/*/usage.json`, drops `pending`, says `Finished N usage records with the response that ran
stop.`, and then builds the pages. A record whose transcript is gone (another computer) stays
pending; a file it cannot parse is left alone. It refuses to write through a link (exit 2).

The record is appended to `<dir>/usage.jsonl`, and added to `runs` in
`usage.json` of a report folder, `<dir>/reports/<YYYY-MM-DD>/` or a rerun's `<YYYY-MM-DD>-<what>/`,
dated from the step's start day to its stop day (local dates), when there is one: of those, the one
with the file changed last, counting files in subfolders and leaving out the `.html` pages `e2e report`
writes and `usage.json`, so a run that edits an existing folder gets its cost there. The stop that creates a folder's `usage.json` starts it with the records of `usage.jsonl` that
no report's `usage.json` holds yet (the steps that ran before the report folder existed). The report page
shows that file as a "Cost of this run" table with a total, and `e2e report --check` calls the page
stale when it changes. Exit codes: 0 when saved, 2 for a usage error, a folder that does not exist,
`stop` with no open run (or one whose `started` is not a time, or that another `stop` is saving), a
file it cannot write, or a `usage.json` it cannot read (the run is still
in `usage.jsonl` then).

### Save an e2e suite's phone cases

The `save_e2e_tests` tool sends the phone cases of an e2e folder to the phone as private test skills. It needs a CodeDroid app build that has the phone tool `save_tests`. An older app makes it stop with "CodeDroid on this phone is too old to save tests. Update CodeDroid on the phone, then call save_e2e_tests again."

### Standalone Claude Code server

```bash
claude mcp add codedroid -- npx -y @codedroid/mcp
npx -y @codedroid/mcp skill install
```

The optional second command installs the skills in `~/.claude/skills`.

### Standalone Codex server

```bash
codex mcp add codedroid -- npx -y @codedroid/mcp
npx -y @codedroid/mcp skill install --codex
```

The optional second command installs the skills in `~/.codex/skills`. For calls longer than Codex's
60-second default timeout, such as APK installation, set `tool_timeout_sec` in
`~/.codex/config.toml`:

```toml
[mcp_servers.codedroid]
command = "npx"
args = ["-y", "@codedroid/mcp"]
tool_timeout_sec = 300
```

### Standalone Antigravity server

In the Antigravity app, open **Customizations** > **MCP Servers** and click **Copy Config File Path**.
Add the server under `mcpServers` in that file (usually `~/.gemini/config/mcp_config.json`), as in
[Other MCP clients](#other-mcp-clients), then install the skills:

```bash
npx -y @codedroid/mcp skill install --dir=$HOME/.gemini/config/skills
```

Use this or the plugin from `setup`, not both: both register the tools.

### Other MCP clients

Add this server configuration to your client's MCP settings:

```json
{
  "mcpServers": {
    "codedroid": {
      "command": "npx",
      "args": ["-y", "@codedroid/mcp"]
    }
  }
}
```

Clients that support Streamable HTTP can also connect to `http://127.0.0.1:4826/mcp`, sending the
token in `~/.codedroid/daemon-token` as `Authorization: Bearer <token>`. The daemon creates the
token the first time it starts and reuses it across restarts and ports, so a stored header keeps
working. To change it, stop **all** of this user's daemons before deleting the file. Invalid or
unreadable credentials cause an error and are never silently replaced. If `~/.codedroid` is read-only,
provision a valid token there first: a regular file owned by your user, containing a cryptographically
random 32-byte value as 64 lowercase hexadecimal characters, with permissions `0600`. The daemon does not search temporary directories for credentials.

The stdio client and the CLI send the token only to a daemon that proves it holds the same one:
they ask `/health?challenge=<random>`, and the daemon answers with an HMAC of the challenge and its
port keyed with the token. They ask before every request, not only when they connect, so a port
that changes hands between two calls (the daemon stopped, someone else bound it) is sent nothing;
the check is one loopback round trip. On a computer with several users, anyone can listen on 127.0.0.1, so
whatever takes the port first and answers `/health` cannot prove anything, is sent nothing, and the
client says so. An HTTP client configured with the token sends it without that check: on a shared
computer, use the stdio client instead. Clients from 0.1.29 and earlier keep working with a newer daemon, the same way: they send
the token without the check, so update every client on a shared computer.

A daemon from 0.1.29 or earlier cannot answer the challenge. The client ends it with a signal when
`ps` shows it is your own CodeDroid daemon started with that `--port`, and starts the new one.
Otherwise (a daemon started without `--port`, or on Windows) it stops and asks you to end what
listens on the port, which `lsof -nP -iTCP:<port> -sTCP:LISTEN` shows; the message gives a pid to
kill only when `ps` confirms it is yours, since an unproven process can claim any pid. Use another
port with `--port=<n>` if it is not yours. If the token was deleted while a daemon was
running, end the daemon process the same way, then reconnect; discovery does not recreate credentials.

After pairing, run `npx -y @codedroid/mcp connect` to start the shared daemon before connecting
an HTTP client.

### Environment variables

| Variable | Description |
| --- | --- |
| `CODEDROID_SERIAL` | Select an adb device when several are connected. `ANDROID_SERIAL` is also supported. |
| `CODEDROID_MCP_PORT` | Set the local daemon port. Default: `4826`. |
| `CODEDROID_MCP_ADB=0` | Leave out the host-side `adb` tool for this client (`--no-adb` does the same); with the `daemon` command, for every client. |
| `CODEDROID_MCP_CLIENT` | Set the client name shown on the phone. Usage records also use it for a call that names no client. |
| `CODEDROID_TOKEN` | The account token `login --ci` printed: the daemon and CLI are signed in with it, and `~/.codedroid/host.json` is not read for an account or written. For CI. |
| `CODEDROID_SERVER` | The CodeDroid server `CODEDROID_TOKEN` is for. Default: `https://orchestrator.codedroid.com`. |
| `ADB` | Set the path to the adb executable. Otherwise it is looked for on `PATH`, in `ANDROID_HOME`, `ANDROID_SDK_ROOT`, and the usual install locations. |
| `CODEDROID_DEBUG=1` | Include stack traces in diagnostic output. |
| `CODEDROID_MCP_UPDATE_CHECK=0` | Stop the daemon's daily look at npm for a newer release. |

## Updates

After `setup`, nothing is left for you to do: a release on npm reaches this computer on its own.

- **The server.** Every plugin and config launches `npx -y @codedroid/mcp@latest`. npm checks the
  registry each time a client starts (and keeps the last download when it is offline), so a new
  release runs the next time the client starts. The daemon from a newer release replaces an older
  one, so every client on the computer shares the new one.
- **What the server brings along.** When the daemon starts, it brings up to its own release what an
  earlier one left behind: the Antigravity plugin folder `setup` copied, `skill install` copies in
  `~/.claude/skills` and `~/.codex/skills` (only ours, found by the CodeDroid app id in each), and a
  config an earlier `setup` pinned to `@codedroid/mcp@<version>`, which moves to `@latest`. It
  installs nothing that was not there, and logs each change to `~/.codedroid/daemon.log`.
- **The plugins' skills.** The Claude Code plugin updates itself when auto-update is on for the
  `codedroid` marketplace, which `setup` and the daemon turn on unless you have set it yourself. Codex
  refreshes a marketplace only when asked: `codex plugin marketplace upgrade codedroid`, then
  `codex plugin add codedroid@codedroid`. `doctor` says when either is behind.
- **Knowing.** Once a day the daemon asks npm for the newest version, sending only the package
  name. When one is out, the daemon log says so and `codedroid_status` carries an `update` field,
  so an agent can tell you to restart the client. `CODEDROID_MCP_UPDATE_CHECK=0` turns the
  check off; `doctor` always asks.

## CLI reference

```bash
npx -y @codedroid/mcp setup
npx -y @codedroid/mcp login
npx -y @codedroid/mcp logout
npx -y @codedroid/mcp pair ABCD-EFGH
npx -y @codedroid/mcp connect
npx -y @codedroid/mcp status
npx -y @codedroid/mcp doctor
npx -y @codedroid/mcp call get_screen
npx -y @codedroid/mcp call tap '{"text": "Display"}'
npx -y @codedroid/mcp flow run e2e/flows/TC-12a.yaml
npx -y @codedroid/mcp viewer
npx -y @codedroid/mcp screencast
npx -y @codedroid/mcp unpair "Pixel 9"
npx -y @codedroid/mcp stop
```

`setup` adds CodeDroid to your coding clients and signs in ([details](#setup-command)). `login` and
`logout` are [the account](#sign-in-the-account). `connect` connects to the phones. `stop` shuts down the local daemon.
`doctor` checks Node, adb, this computer's pairing and token, the daemon, each phone's link and
which coding clients have CodeDroid, one line each with what to fix, and exits 1 when something
needs fixing. `flow run` replays a [flow](#flows-record-and-replay); `viewer` opens the
[live view](#live-view-the-viewer), and `screencast` the [video one](#screencast-live-video-and-control).

### Several phones

Every phone signed in to CodeDroid with your account is there once you `login`. Phones plugged in to
this computer are set up together, from nothing, by one `setup` ([setup command](#setup-command)).
A phone signed in with another account is paired when `setup` sets it up over adb (or with `pair` and a code from an older CodeDroid). Pairing another phone keeps the earlier ones. Pairing the same phone again
replaces its old pairing. Reinstalling CodeDroid or clearing its data gives the phone a new id: on
your account the new install replaces the old one in the list, and an old pairing stays until you
`unpair` it. `unpair` also takes any offline phone off your account's list (sold, wiped, or left
over from an app too old to be recognised after a reinstall); it is listed again if it comes back.
The running daemon picks up `login`, `pair` and `unpair` on its next request, so clients
stay connected.

A phone on this computer's adb with CodeDroid on it is there too, with nothing to sign in or pair
([Architecture](#architecture)). `codedroid_devices` shows its serial as `adb`.

Every phone tool takes a `device` argument. It can be a phone's id, the start of its id, or its
model or part of the model ("Pixel" for "Google Pixel 5"), as long as it names only one paired
phone. The `codedroid_devices` tool lists the paired phones and the state of each link, without
connecting. With one phone paired, `device` is optional. With several, a
call without it fails and lists the paired phones. Each phone has its own link and its own queue,
so calls to different phones run side by side, and one phone going offline doesn't affect the
others. With several phones, resource URIs end in `?device=<id>`.

`status`, `connect` and the `codedroid_status` tool report every paired phone, or only the phone
you name (`npx -y @codedroid/mcp status "Pixel 9"`, or `{"device": "Pixel 9"}`). The CLI's `call`
takes `device` the same way: `npx -y @codedroid/mcp call get_screen '{"device": "Pixel 9"}'`.

### Shared phones: claims and status

A phone can serve several agents and computers at once: your own agents, coworkers signed in with
the same account or paired with the phone, the hosted connector, and CI. CodeDroid on the phone
keeps each job whole, so another caller's tap never lands in the middle of yours:

- **Claims.** `claim_device` holds the phone for the calling agent (`purpose`, shown to others;
  `idle_minutes`, 15 by default, up to 30). Every call by the holder renews it; a running task keeps
  it. `release_device` lets it go. An agent that never claims still gets a 5-minute hold from its
  first action on a free phone; reading the screen takes none.
- **Everyone else** gets `in_use` on every call but `device_info`, `claim_device` and
  `release_device`. The reply names the holder (for example "claude-code on ana-mbp"), its purpose,
  and how long until it frees.
- **Status.** `codedroid_devices` lists each phone as `available`, `in_use` (with `lease`: `holder`,
  `yours`, `purpose`, `held_s`, `idle_s`, `frees_in_s`) or `offline`. With several phones,
  `claim_device` with `device` "any" takes whichever is available and says its id.
- **Who is who.** The holder is the computer, as the relay knows it from its login or pairing, and
  on the local bridge the agent session within it, so two agents on one computer are kept apart too.
  `force` takes a hold over from another session of the same computer only (an agent that crashed);
  nothing takes it from another computer. The CLI's commands (`call`, `flow run`, `viewer`, `screencast`) are the
  computer itself: they run under its agents' holds but never renew, replace or release them, and a
  viewer left open never keeps a phone held.
- **Letting go by itself.** A hold lapses after its idle time with no call. A client that ends its
  session releases what it held. `flow run` claims a free phone for the run and releases it after.
  On the phone, Stop on "... is using this device", or removing the computer in Settings > Computers,
  ends the hold. Restarting the daemon keeps holds; restarting CodeDroid ends them.

A CodeDroid too old for claims shows `status: "online"`, and its calls are only serialized.

## CI: replay flows from GitHub Actions

A [flow](#flows-record-and-replay) replays on your own phone from any runner, with no emulator and
no cable: the phone stays wherever it is, online, with CodeDroid open. Once, on your computer:

```bash
npx -y @codedroid/mcp login --ci
```

It prints a token and saves nothing. Keep it as the repository secret `CODEDROID_TOKEN`. It is a
login like any other: the phone shows it in **Settings → Computers**, and it stays valid while used
at least every 30 days. Then, in a workflow:

```yaml
- uses: codedroid-ai/codedroid-mcp/action@main
  with:
    token: ${{ secrets.CODEDROID_TOKEN }}
    flow: e2e/flows/TC-01.yaml
    device: Pixel 9          # optional with one phone on the account
```

The action runs `npx -y @codedroid/mcp flow run` with `CODEDROID_TOKEN` set; its `version` input
pins the package (this release by default), `env` passes `KEY=VALUE,...` to the flow, and
`screenshots` names a directory for `takeScreenshot` to upload afterwards. The step fails when a
step of the flow fails, with the screen at that point in the log. Anything else runs the same way:
`CODEDROID_TOKEN=... npx -y @codedroid/mcp call get_screen`.

The phone must be signed in to CodeDroid with the account, online, and must have allowed the login
once (tap **Allow** the first time, or set the phone up with `setup` from a signed-in computer, which
allows the account's computers without asking).

## Troubleshooting

Run `npx -y @codedroid/mcp doctor` for every check at once, `npx -y @codedroid/mcp status` for the
phones, or call `codedroid_status` from your agent to diagnose a connection problem.

| Problem | Action |
| --- | --- |
| Computer is not signed in or paired, or the login or pairing was removed | Run `npx -y @codedroid/mcp login`, or plug the phone in with USB debugging on and run `npx -y @codedroid/mcp setup`. |
| Signed in, but no phone is listed | On the phone, open CodeDroid signed in with the same Google account, online. The daemon lists the account's phones again within five minutes; `codedroid_devices` and `status` list them at once. |
| `setup` waits for sign-in | On the phone, tap send in CodeDroid and sign in with Google. |
| `setup` says the phone blocked installing over USB | Turn on **Install via USB** in Developer options (some Xiaomi and Oppo phones), then run it again. |
| Phone is not connected | Open CodeDroid, check its internet connection and sign-in, and enable **Allow computers to connect**. |
| A phone is listed twice, and one never connects | CodeDroid was reinstalled, so that entry is old. Run `npx -y @codedroid/mcp unpair <id>` with the id from `status`. |
| Connection is awaiting approval | Tap **Allow** on the phone. |
| Connection was denied | Wait one minute, run `npx -y @codedroid/mcp connect`, then tap **Allow**. |
| Connection was stopped on the phone | Wait one minute before reconnecting. |
| adb cannot find the phone | Connect it over USB, or run `adb pair <ip:port>` followed by `adb connect <ip:port>` for wireless debugging. |
| The agent has no `adb` tool | Check that `--no-adb` or `CODEDROID_MCP_ADB=0` is not set for the client or the daemon: see [adb setup](#adb-setup). |
| Daemon needs an authentication upgrade, or cannot prove it holds the token | If it is your own daemon, end it (`lsof -nP -iTCP:<port> -sTCP:LISTEN` shows its pid), then reconnect. If it is not (another user's, on a shared computer), use another port: `--port=<n>`. |
| `Unauthorized: send this user's daemon token` | Update the client (`npx -y @codedroid/mcp@latest`). An HTTP client must send the token in `~/.codedroid/daemon-token`. |

Force-stopping or running instrumentation against `com.codedroid.agent` disables its accessibility
service. Re-enable it in Android Accessibility settings afterward. Clearing the app's data also
signs it out. UiAutomator tests and `uiautomator dump` temporarily suspend CodeDroid's
accessibility access while they run.

## Architecture

```text
MCP client → stdio bridge → local daemon → CodeDroid relay → Android app
                              ├── adb forward ────────────→ Android app (phone on this computer's adb)
                              └── local adb
```

A phone on this computer's adb, by USB, Wireless debugging or as an emulator, is reached over adb
itself: the daemon forwards a local port to CodeDroid's socket on the phone (`adb forward tcp:0
localabstract:<socket>`). No server, sign-in or pairing is in between, and calls are faster
(about 50 ms for `get_screen` against 130 ms through the relay on the same phone). The phone
accepts that socket only from adb, and asks nothing: adb's own authorization on the phone is the
consent, as it is for `setup`. It needs a CodeDroid version with the local link, its
Accessibility on, and **Allow computers to connect** on. The daemon reads `adb devices` every 10 s,
so a phone plugged in shows up by itself; a phone also on your account or paired is one phone,
reached over adb while it is plugged in and through the relay otherwise. A phone refused on the
device (Stop) is not retried through the relay. `--no-adb` turns this off with the `adb` tool.

All clients on a computer share a local daemon and its connection to each paired phone. The
phone and daemon each open an outbound WebSocket to the CodeDroid server. The phone reconnects
after a restart or network change. MCP screen interactions are serialized on each phone, and the
phone's claims keep one agent's job from being interleaved with another's, from any computer
([Shared phones](#shared-phones-claims-and-status)). If the
daemon restarts, the stdio bridge opens a new session on its next request, so the MCP client
doesn't need to reconnect. A client newer than the running daemon replaces it, keeping `--no-adb`,
so an upgrade reaches every client on the computer. A call in flight at that moment gets an error.

Calls interrupted by a connection loss are not automatically replayed: an action may have
completed before its response was lost. Read the screen before deciding whether to retry.

The account's login and the pairing credentials, one per paired phone, are stored in
`~/.codedroid/host.json`, readable only by your user account. The account connects to each of its
phones with a short-lived access token renewed from the login as needed. The
daemon serves MCP on loopback only and requires your daemon token, kept in
`~/.codedroid/daemon-token` (0600): the daemon creates it the first time it starts, and clients on
this computer read it. A process that cannot read your home directory cannot drive the phone or the
`adb` tool, nor get the token by answering on the daemon's port first: the client sends it only to a
daemon that proves it holds it. The host-side `adb` tool runs commands on this computer, within the limits in
[adb setup](#adb-setup). Daemon logs are written to `~/.codedroid/daemon.log`.

## Development

From the package directory:

```bash
npm install
npm test
claude mcp add -s local codedroid -- node "$PWD/src/index.js"
```

Run a client from this repository with that local server. `.mcp.json` here is the plugin's, and
`npx @codedroid/mcp` can't start inside this package: npm finds the package in the project itself
and looks for a `codedroid-mcp` bin that was never linked, so the server exits with
`command not found`. The plugin needs the file at the root, so it stays.

The npm tests run without a phone, relay server, or adb. In the monorepo, the Android app's MCP
JVM tests also verify the bridge against the app's server implementation and export the tool
fixture used by the skill tests. Install the package's npm dependencies before running those
contract tests from `CodeDroid-app/`:

```bash
./gradlew :app:testDebugUnitTest --tests 'com.codedroid.agent.mcp.*'
```

These tests export `test/fixtures/phone-tools.json` and run `test/phone-contract.mjs` against
the app's MCP server through a test relay.

`docs/tools.md` is generated from the daemon's `tools/list` (with the phone's tools from that
fixture). After changing a tool, run `npm run docs:tools`; `npm test` fails while it is stale, while
the Tools table above leaves a tool out, or while the live suite neither checks nor skips one.

To check every tool on a real phone, unlocked, run the live suite. It starts a daemon from this
checkout with your sign-in, works in Settings and on the home screen, and prints a result per tool:

```bash
npm run test:live                      # picks the phone and the links
npm run test:live -- pixel             # a phone by id or part of its model
npm run test:live -- --relay           # only through CodeDroid's relay (--adb: only over adb)
npm run test:live -- --task            # also run_task and friends (uses CodeDroid credits)
npm run test:live -- --apk=app.apk     # also install_apk
npm run test:live -- --only=tap,swipe  # just these, with the checks every run needs
```

With no phone named, it takes the one connected and available phone, or, in a terminal, asks
which (phones on adb first). A phone on this computer's adb gets two passes, over adb and then
through the relay, which is what a release that touches the transports or the phone's tools needs;
any other phone gets the relay pass. `--relay` fails if the daemon reaches the phone over adb
anyway, and `--adb` if it does not.

Each run leaves its evidence in `test/live/runs/<time>/<adb|relay>/` (`runs/latest` is the last
run; `--out=<dir>` puts it elsewhere): every tool call with its full reply, the daemon's log, and,
when the phone is on this computer's adb, its logcat streamed for the whole run, read out of band
even through the relay. For each failed check it keeps the screen and a screenshot right after it,
and that check's window of logcat. Start from `TRIAGE.md`: it lists the failures, the command that
reruns only them, and how to tell an app bug from an MCP bug, a test bug or the environment.

### Release

A merge to `main` is a release. `main` is what the Claude Code and Codex marketplaces install, and
the version is what tells a client that there is something new, so every pull request that changes
what ships carries a new version, and CI holds it to that.

1. `node scripts/set-version.mjs <x.y.z>`: sets it in `package.json` and its lock, `src/version.js`,
   the Claude, Codex and Antigravity plugin manifests, `server.json` and the GitHub Action's default
   version, and runs
   `scripts/sync-claude-plugin.mjs`, which sets it in `claude-plugin/` and copies the skills there
   (run that one after any change to `skills/` too). `npm test` fails while any of them disagrees.
2. Run `npm test`, `claude plugin validate .claude-plugin/plugin.json` and
   `claude plugin validate claude-plugin --profile directory --strict`, and open the pull request.
   CI (`ci.yml`) runs the tests on Node 20, 22 and 24, and checks that the version is not on npm
   yet and is newer than npm's `latest`; a pull request that changes `src/`, `skills/` or a manifest
   without a new version fails, unless it has the `no-release` label (part of a change a later
   pull request releases).
3. Merge. `release.yml` publishes to npm with provenance, tags `v<x.y.z>`, writes the GitHub release
   with generated notes, and runs **Publish to MCP Registry** for the
   [MCP Registry](https://registry.modelcontextprotocol.io). A merge whose version is on npm already
   does nothing. Clients launch `@codedroid/mcp@latest`, so the release is with them on their next
   start; the Claude plugin directory follows `main` for `claude-plugin/` and checks each commit itself.

Publishing needs npm to trust the workflow, once: on npmjs.com, under the package's **Settings** >
**Trusted publishing**, add GitHub Actions with repository `codedroid-ai/codedroid-mcp` and
workflow `release.yml`. Or put a granular automation token in the repository's secrets as
`NPM_TOKEN`, which the workflow uses when it is there. By hand, `npm publish --access public` from a
checkout of `main` still works; `release.yml` then adds the tag and the GitHub release the next time it
runs (`gh workflow run release.yml`), and **Publish to MCP Registry** is run by hand
(`gh workflow run publish-mcp-registry.yml`).

