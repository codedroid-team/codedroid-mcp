# Live suite

Every CodeDroid MCP tool, called end to end on a real Android phone: a daemon from this checkout, an
MCP client, the link (this computer's adb or CodeDroid's relay), and CodeDroid on the phone. It is
not part of `npm test`, and it needs a phone you can hand over for a few minutes.

## Run it

You need:

- This checkout, with `npm install` done.
- This computer signed in to CodeDroid (`npx -y @codedroid/mcp login`), or `CODEDROID_TOKEN` set.
- The phone online in CodeDroid on the same account, with accessibility on, unlocked, the screen on,
  and Settings in English. For the adb pass, and for logcat, also on this computer's adb (USB or
  Wireless debugging).

```bash
npm run test:live                                # the one phone ready (asks if several), every link it has
npm run test:live -- <device>                    # a phone by id, or part of its model
npm run test:live -- <device> --relay            # only through CodeDroid's relay
npm run test:live -- <device> --adb              # only over this computer's adb
npm run test:live -- <device> --task --apk=a.apk # also the task tools (uses credits) and install_apk
npm run test:live -- <device> --only=tap,swipe   # just these tools, with the checks every run needs
npm run test:live -- --help
```

A phone on adb gets two passes, over adb and then through the relay; any other phone gets the relay
pass. Before a release that touches the links or the phone's tools, run both. A pass takes about a
minute. The command exits 1 if any check in any pass failed.

| Flag | Does |
| --- | --- |
| `--relay`, `--adb` | One pass, over that link only. Fails if the daemon reaches the phone the other way. |
| `--task` | Also runs `run_task`, `get_task`, `answer_task` and `cancel_task`. Uses CodeDroid credits. |
| `--apk=<path>` | Also installs this APK with `install_apk`. |
| `--only=<tools>` | Only these tools' checks, plus the five setup and release checks. A tool of the recording or task group brings its group. |
| `--serial=<serial>` | The phone's adb serial for logcat, when the suite cannot match it to the CodeDroid phone. |
| `--out=<dir>` | Where the evidence goes, instead of `test/live/runs/`. |

## What it checks

In order, in Settings and on the home screen. Each check is one tool's main path, or how it refuses
a bad call.

| Tool | Does | Passes when |
| --- | --- | --- |
| `codedroid_devices` | Lists the phones | The phone is connected, over the expected link |
| `codedroid_status` | Reports the connection | No error |
| `claim_device` | Claims the phone for 10 minutes | `claimed` and `yours` |
| `device_info` | Reads the phone | Model, Android, CodeDroid version and screen size present; accessibility on, signed in, unlocked. Otherwise the pass stops here. |
| `list_apps` | Searches "settings" | Settings is listed |
| `press_key` | Presses home | No error |
| `open_app` | Opens Settings on its first page | Settings is in front |
| `wait_for` | Waits 1.5 s for text that is not there | `met: false`, not a hang |
| `get_screen` | Reads Settings | `app:` line and numbered elements |
| `get_screen` | `screenshot`, `interactive_only`, `diff` | A JPEG; clickable elements; one-line diff of an unchanged screen |
| `take_screenshot` | Captures the screen | A JPEG |
| `tap` | Taps "Apps" by text | `screen_changed: true` |
| `tap` | Taps node 99999, then nothing | An error code, then `bad_args` |
| `swipe` | Swipes up in Settings | No error |
| `scroll_until` ¹ | Scrolls to "About" | `found: true` |
| `long_press` | Long-presses mid-screen | No error |
| `type_text` | Types "wifi" into Settings search | "wifi" is on screen. Skipped if there is no "Search settings" field. |
| `dismiss_keyboard` ¹ | Hides the keyboard | No error |
| `clipboard` | Sets, reads back, restores the old value | Reads back what was set |
| `notifications` ¹ | Reads the notification shade | No error |
| `open_url` ¹ | Opens https://example.com | No error |
| `alert` ¹ | Dismisses a dialog when none is open | An error code with a hint |
| `batch` | Home, open Settings, wait for "Apps", in one call | Every step ran and the wait was met |
| `record_start` | Records: open Settings, tap "Apps", back | No error |
| `record_stop` | Saves the recording | A Maestro flow with `launchApp` and the tap |
| `run_flow` | Replays that flow | `Passed` |
| `screencast` | Starts a cast, then stops it | Frames arrive within 20 s |
| `adb` ² | `shell getprop ro.product.model` | Prints the model |
| `install_apk` ² | Installs `--apk` | No error |
| `run_task` ² | Starts "Open the Settings app, then stop." | A `task_id` |
| `get_task` ² | Reads that task | A `status` |
| `answer_task` ² | Answers it | Accepted, or an error code |
| `cancel_task` ² | Cancels it | `cancelled`, or an error code |
| `release_device` | Goes home, releases the phone | `released: true`. Runs even after a failure. |

¹ Skipped, saying so, when the phone's CodeDroid is too old to have the tool.
² Optional: `adb` in the adb pass only; `install_apk` with `--apk`; the task tools with `--task`.

Never run, because they write to the account or set the phone up: `save_tests`, `save_e2e_tests`,
`codedroid_setup_phone`.

Every pass also fails if a tool the daemon offers is neither checked nor skipped here, or if it
stopped before reaching a tool it should have checked. `npm test` fails if `live.mjs` or this table
leaves out a tool.

It does not check each tool's every option, your own apps, several agents or phones at once, a link
that drops mid-run, or Settings in another language.

## When something fails

Each pass leaves its evidence in `test/live/runs/<time>/<adb|relay>/`, and `runs/latest` is the last
run. Open `TRIAGE.md` first. It lists the failures, the command that reruns only those, and how to
tell an app bug from an MCP bug, a test bug or the environment.

| File | Holds |
| --- | --- |
| `TRIAGE.md` | The phone, CodeDroid version, link, commit; the failures; the rerun command |
| `calls.jsonl` | Every tool call: check, arguments, full reply, timing |
| `daemon.log` | The daemon's side: connections, reconnects, errors |
| `logcat.txt`, `codedroid.txt`, `crashes.txt` | The phone's logcat for the pass, CodeDroid's lines, crashes and ANRs |
| `phone-start.txt`, `phone-end.txt` | Build, CodeDroid version and pid, accessibility, the window in front |
| `failures/<n>-<tool>/` | That check's calls, the screen and a screenshot right after it, its logcat (±3 s) |

Logcat is read over adb on the side, so a relay pass still has it as long as the phone is on this
computer's adb. For a phone only on the relay, the logcat and `phone-*.txt` files are missing.

## Adding a tool

Add a check to `live.mjs` (or a reason to `SKIPPED`) and a row to the table above. `npm test` fails
until both name it.
