# CodeDroid

Test the Android app you are building on your own Android phone. Claude builds and installs your
debug build, opens it on the phone, reads each screen, taps and types through the screens your
change touches, checks the logs for crashes, and tells you what it saw, through
[CodeDroid](https://www.codedroid.com).

The plugin's tools act only in the app under test: an app on the phone built for debugging
(`android:debuggable`), and Android's own permission prompts, installer screens and system dialogs,
such as those it opens. They do not open, read or type into your other apps; with one in front,
they say only which app it is.

## Get started

1. Install CodeDroid on your phone from
   [Google Play](https://play.google.com/store/apps/details?id=com.codedroid.agent), sign in with
   Google, and turn on its accessibility service when it asks.
2. Install this plugin. The first time Claude uses it, sign in with the same Google account.
3. On the phone, tap **Allow** when CodeDroid asks whether Claude may use it.
4. For installing builds, logs and instrumentation tests, have the Android SDK's `adb` on your
   computer and the phone on USB or Wireless debugging. Without it, Claude can still drive and
   check an app that is already installed.

Then ask Claude, from your Android project:

> Build the debug app, install it on my phone, and check the change I just made to the sign-in screen.

- "Open my app on the phone, go to Settings, and take a screenshot of the new toggle."
- "Run the sign-up flow in my app on the phone and tell me where it breaks."
- "Reproduce the crash when I rotate the checkout screen, and show me the stack trace."

## What it includes

- **MCP tools**, from CodeDroid's hosted server: read the screen, take screenshots, tap, type,
  swipe, press Back or Home, and open the app under test, on one phone or several on your account
  (`codedroid_devices` lists them).
- **Skills**: `codedroid-phone` teaches Claude to drive the app one checked step at a time;
  `test-on-device` walks it through building, installing and verifying an Android app change.

## What runs on your computer

The plugin installs nothing on your computer and declares no local server. The `test-on-device`
skill asks Claude to run these with its own shell tool, and Claude Code asks you before each one
unless you have allowed it:

- your project's build, for example `./gradlew :app:assembleDebug`;
- `adb`, when the phone is on USB or Wireless debugging: `adb install` for the build, `adb logcat`
  for crashes, `adb shell am instrument` for instrumentation tests, and `adb shell` settings for
  rotation and dark theme, which it puts back afterwards.

## Privacy and security

Claude signs in to CodeDroid with your Google account over OAuth; Claude does not receive your
Google password. The token it holds can be revoked from CodeDroid on the phone: **Settings >
Computers**.

Tool calls go over TLS to CodeDroid's server, `orchestrator.codedroid.com`, which relays them to
your phone. What they carry: the screen contents and screenshots of the app under test, and the
text Claude types into it. The relay passes them through without storing them. Claude, and so
Anthropic, receives what the tools return, as with any tool. This plugin has no tool that runs
CodeDroid's own phone agent, so its tool calls are not sent to CodeDroid's AI model provider.

The tools that tap, type, swipe or open an app are marked as changing things on your phone
(`destructiveHint`); the ones that only read are marked read-only. The phone asks you to
**Allow** Claude the first time, shows when it is in use, and has a **Stop** button that
disconnects it.

CodeDroid keeps usage records under your account: connecting, and for each tool call its name,
whether it worked, its error code and how long it took. Usage records never include tool
arguments, screen contents or text Claude types. CodeDroid is not intended for users under 18. See
the [privacy policy](https://www.codedroid.com/privacy#claude-plugin) and [terms](https://www.codedroid.com/terms).

## Need help?

[Open an issue](https://github.com/codedroid-team/codedroid-mcp/issues), or revoke and reconnect
from **CodeDroid > Settings > Computers** on the phone.

## License

[MIT](LICENSE) © 2026 CodeDroid
