/**
 * The guided `setup` (and the end of `login`), as a person at a terminal goes through it: three
 * numbered steps, each asked about before anything changes, and next steps worth trying at the end.
 *
 *   1. Coding clients: add CodeDroid to all of them, choose one by one, or stop.
 *   2. The account: sign in with Google, so every device on it is reached.
 *   3. Devices: set up the ones on adb, then connect to each one, asked about one at a time. Devices
 *      are listed newest first, online before offline, and the entries an earlier install of
 *      CodeDroid left behind on a device that is online now are folded under it.
 *
 * With --yes, or outside a terminal, nothing is asked: every client is set up and every device
 * connected, as a script expects. The text is the same, without colors.
 */
import os from "os";
import { fetchDevices, login } from "./account.js";
import { DEFAULT_SERVER, deviceKey, pair, readAccount, readHosts, readPairings, saveHosts } from "./host.js";
import { findPhones, setUpPhones } from "./phone-setup.js";
import { MANUAL_SETUP, clients, pickClients } from "./setup.js";
import { pad, timeAgo } from "./terminal.js";
import { VERSION } from "./version.js";

const PLAY_URL = "https://play.google.com/store/apps/details?id=com.codedroid.agent";
const DOCS_URL = "https://github.com/codedroid-ai/codedroid-mcp#usage";
const SETUP_CMD = "npx -y @codedroid/mcp setup";
const LOGIN_CMD = "npx -y @codedroid/mcp login";

// How long setup waits for a device to join the account it just signed in with, and how often it looks.
const ACCOUNT_PHONE_WAIT_MS = 10 * 60_000;
const ACCOUNT_PHONE_POLL_MS = 5_000;
/** How long one device gets to connect and be allowed, the daemon's status timeout. */
const CONNECT_TIMEOUT_MS = 150_000;

/** The prompts to try first, and where to go from them: the end of every setup. */
const TRY_PROMPTS = [
  '"What is on my device\'s screen right now?"',
  '"Open Settings on my device and turn on dark mode."',
  '"Install my app\'s debug build on the device, go through sign-up, and fix whatever breaks."',
];
const GO_FURTHER = [
  ["/app-e2e", "test an app end to end on the device, with a report of what passed"],
  ["npx -y @codedroid/mcp screencast", "watch the device's screen live while the agent works"],
  ["npx -y @codedroid/mcp doctor", "check Node, adb, the sign-in, the daemon and every client"],
];

/** Setup, stopped by the person: setup's exit is clean, nothing is left half done. */
class Stopped extends Error {}

const shortId = (key) => String(key ?? "").slice(0, 8);
/** [text] with the home directory as ~, so a path fits on the line. */
const tilde = (text) => String(text).replaceAll(os.homedir(), "~");

/** The result statuses of a client's setup, each with its mark. */
const CLIENT_MARKS = { added: "ok", updated: "ok", present: "dot", skipped: "warn", failed: "fail" };

/**
 * Step 1. Returns the next step about the clients: restart them, add CodeDroid by hand, or nothing.
 * Throws Stopped when the person stops setup here.
 */
async function stepClients(t, args, { all = clients() } = {}) {
  const { c } = t;
  t.heading(1, "Coding clients");
  const picked = pickClients(all, args.client);
  if (!picked.length) {
    t.warn("No supported coding client found on this computer.");
    t.note(`Looked for Claude Code, Codex, Antigravity, Cursor, VS Code, Claude Desktop, Windsurf and Zed.`);
    t.blank();
    return [`Add CodeDroid to your coding client by hand: ${MANUAL_SETUP}`];
  }
  const names = picked.map((client) => client.name);
  t.body(`Found ${names.length === 1 ? names[0] : `${names.length}: ${names.join(", ")}`}.`);
  let chosen = picked;
  if (!args.yes && t.interactive) {
    for (;;) {
      const choice = await t.select("Add CodeDroid to them?", [
        { label: picked.length === 1 ? `Add to ${names[0]}` : `Add to all ${picked.length}`, value: "all" },
        { label: "Choose one by one", value: "choose" },
        { label: "No, stop setup", value: "stop" },
      ]);
      if (choice === "stop") {
        if (await t.confirm("Stop setup now? Nothing has been changed yet.", { yes: false })) throw new Stopped();
        continue;
      }
      if (choice === "all") break;
      chosen = [];
      for (const client of picked) if (await t.confirm(`Add CodeDroid to ${client.name}?`)) chosen.push(client);
      break;
    }
  }
  if (!chosen.length) {
    t.note("None chosen.");
    t.blank();
    return [`Add CodeDroid to a coding client later: ${SETUP_CMD}`];
  }
  const width = Math.max(...chosen.map((client) => client.name.length));
  const changed = [];
  for (const client of chosen) {
    let result;
    try {
      result = await t.spin(`Setting up ${client.name}`, async () => client.setup(), { done: () => null });
    } catch (e) {
      result = { status: "failed", detail: `failed: ${e.message}. Add the server by hand: ${MANUAL_SETUP}` };
    }
    const label = `${pad(c.bold(client.name), width)}  ${tilde(result.detail)}`;
    const mark = CLIENT_MARKS[result.status] ?? "dot";
    if (mark === "dot") t.body(`${t.dot(true)} ${label}`);
    else t[mark](label);
    if (result.status === "added" || result.status === "updated") changed.push(client.name);
    if (result.status === "failed") process.exitCode = 1;
  }
  t.blank();
  return changed.length ? [`Restart ${joinNames(changed)} so ${changed.length === 1 ? "it loads" : "they load"} CodeDroid.`] : [];
}

/** Step 2: the account this computer is signed in with, signing in when it is not. Returns it, or null. */
async function stepAccount(t, args) {
  const { c } = t;
  t.heading(2, "Your account");
  let account = readAccount();
  if (account) {
    t.ok(`Signed in as ${c.bold(account.email ?? "your account")}.`);
    t.note(`To switch accounts: ${c.cyan("npx -y @codedroid/mcp logout")}`);
    t.blank();
    return account;
  }
  if (args["no-login"] || !t.interactive) {
    t.note(`Not signed in. ${args["no-login"] ? "" : "Sign in from a terminal to reach the devices on your account: "}${args["no-login"] ? "" : c.cyan(LOGIN_CMD)}`.trim());
    t.blank();
    return null;
  }
  if (!(await t.confirm("Sign in with Google to reach your devices?"))) {
    t.note(`Skipped. Later: ${c.cyan(LOGIN_CMD)}`);
    t.blank();
    return null;
  }
  try {
    account = await login({ server: args.server ?? DEFAULT_SERVER, ...loginOutput(t) });
    t.ok(`Signed in as ${c.bold(account.email ?? "your account")}.`);
  } catch (e) {
    t.fail(`Not signed in: ${e.message}`);
  }
  t.blank();
  return account;
}

/** How login talks at [t]: its lines in the gutter, the code to check bold, a spinner while it waits. */
export function loginOutput(t) {
  const { c } = t;
  return {
    log: (line) => t.body(line),
    highlight: (code) => c.bold(c.cyan(code)),
    waiting: (work) => t.spin("Waiting for you to sign in", work, { done: () => null, failed: () => null }),
  };
}

/**
 * The devices on adb, set up one by one as the person agrees: returns the hosts it reached, and
 * the next step when one was not set up. Outside a terminal every device is set up, and CodeDroid
 * installed only with --yes.
 */
async function stepAdbPhones(t, args) {
  const { c } = t;
  const found = await t.spin("Looking for devices on adb", () => findPhones(), { done: () => null });
  const devices = found.phones ?? [];
  if (!devices.length) {
    const reason = found.problem ?? "No device on adb.";
    t.note(/not found|not on PATH|install/i.test(reason) ? `No device over USB: ${reason}` : reason === "No device on adb." ? "No device on USB or Wireless debugging (adb)." : reason);
    return { reached: [], steps: [], found: false };
  }
  t.body(`On adb (USB or Wireless debugging):`);
  for (const p of devices) {
    const name = p.model ? `${c.bold(p.model)} ${c.dim(p.serial)}` : c.bold(p.serial);
    t.body(`${t.dot(!p.problem)} ${name}  ${c.dim(p.problem ?? (p.installed ? "CodeDroid installed" : "CodeDroid not installed"))}`);
  }
  const usable = devices.filter((p) => !p.problem);
  let chosen = usable;
  let install = args.yes ? true : t.interactive ? null : false;
  if (!args.yes && t.interactive) {
    chosen = [];
    for (const p of usable) {
      if (await t.confirm(`Set up ${p.label}${p.installed ? "" : ", installing CodeDroid on it"}?`)) chosen.push(p);
    }
    install = chosen.some((p) => !p.installed) ? true : null;
  }
  const toSetUp = chosen.length ? devices.filter((p) => p.problem || chosen.includes(p)) : [];
  if (!toSetUp.length) {
    t.note("No device on adb set up.");
    return { reached: [], found: true, steps: usable.length ? [`Set up a device on USB later: ${SETUP_CMD}`] : [`Fix what is said above, then run setup again: ${SETUP_CMD}`] };
  }
  let results;
  try {
    results = await t.spin(
      `Setting up ${joinNames(chosen.map((p) => p.label))}`,
      (status) =>
        setUpPhones({
          phones: toSetUp,
          log: status,
          // Never unasked: without a terminal to ask in, only --yes installs (agents have codedroid_setup_phone).
          confirmInstall: async (model) => install ?? (await t.confirm(`Install CodeDroid on ${model} and set it up?`, { fallback: false })),
        }),
      { done: () => null, long: true },
    );
  } catch {
    process.exitCode = 1;
    return { reached: [], found: true, steps: [`Fix what is said above, then run setup again: ${SETUP_CMD}`] };
  }
  const reached = [];
  let notInstalled = false;
  let failed = false;
  for (const r of results) {
    const label = toSetUp.length > 1 ? `${c.bold(r.label)}  ${r.detail}` : r.detail;
    if (r.status === "paired" || r.status === "already-paired") {
      t.ok(label);
      reached.push(r.host);
    } else if (r.status === "not-installed") {
      t.warn(label);
      notInstalled = true;
    } else {
      t.fail(label);
      failed = true;
    }
  }
  // Without a terminal, a device left without CodeDroid is a failure: a script asked for it with no --yes.
  if (failed || (notInstalled && !t.interactive)) process.exitCode = 1;
  const steps = [];
  if (notInstalled) steps.push(`Run setup again and let it install CodeDroid: ${SETUP_CMD}${t.interactive ? "" : " --yes"}`);
  if (failed) steps.push(`Fix what is said above, then run setup again: ${SETUP_CMD}`);
  return { reached, steps, found: true };
}

/**
 * The devices this computer reaches, grouped for the list: one group per model, with the entries
 * an earlier install left behind (offline, under a device of the same model that is online) folded
 * into `older`. Groups come online first, then by when last seen, then by model.
 */
export function groupPhones(hosts, { listed = [], now = Date.now() } = {}) {
  const byId = new Map(listed.map((d) => [String(d.id), d]));
  const entries = hosts.map((host) => {
    const key = String(deviceKey(host));
    const device = byId.get(key);
    const online = device ? device.linked === true : host.serial ? true : null;
    return { host, key, model: host.device?.model ?? "unknown model", online, lastSeen: device?.last_seen ?? null };
  });
  // Online first; then the account's entries, which the server still lists; then pairings, whose
  // devices nothing here has asked.
  const rank = (e) => (e.online === true ? 0 : e.host.account ? 1 : 2);
  const seen = (e) => Date.parse(e.lastSeen ?? "") || 0;
  entries.sort((a, b) => rank(a) - rank(b) || seen(b) - seen(a) || (a.host.account ? 0 : 1) - (b.host.account ? 0 : 1) || a.model.localeCompare(b.model));
  const groups = [];
  for (const entry of entries) {
    const group = groups.find((g) => g.model === entry.model);
    if (!group) groups.push({ model: entry.model, main: [entry], older: [] });
    else if (group.main.some((e) => e.online === true) && entry.online !== true) group.older.push(entry);
    else group.main.push(entry);
  }
  // A group with no device online shows its entries as one device with several ids: the newest is tried.
  return groups.map((g) => ({ ...g, online: g.main.some((e) => e.online === true), older: [...g.older, ...g.main.slice(1).filter((e) => e.online !== true)], main: g.main.filter((e, i) => i === 0 || e.online === true), now }));
}

/** One line of the device list for [group]: mark, model, state, ids. */
function phoneLine(t, group) {
  const { c } = t;
  const first = group.main[0];
  const state = group.online ? c.green("online") : first.online === null ? c.dim("paired, not seen yet") : c.dim("offline");
  const when = first.lastSeen && !group.online ? c.dim(`, last seen ${timeAgo(first.lastSeen, group.now)}`) : "";
  const ids = c.dim(group.main.map((e) => shortId(e.key)).join(", "));
  return `${t.dot(group.online)} ${pad(c.bold(group.model), 30)}  ${pad(state + when, 26)}  ${ids}`;
}

/**
 * Connects to each chosen device in turn through the daemon, so one device at a time asks whether
 * to allow this computer. Returns how many connected, and the names of those that did not.
 */
async function connectEach(t, entries, { daemonClient }) {
  const { c } = t;
  let connected = 0;
  const failed = [];
  const client = await t.spin("Starting the CodeDroid daemon", daemonClient, { done: () => null });
  try {
    for (const entry of entries) {
      const name = entry.model;
      const status = await t.spin(
        `${entry.online === false ? "Waiting for" : "Connecting to"} ${c.bold(name)} ${c.gray(`· tap ${c.bold("Allow")} if it asks`)}`,
        async () => {
          const result = await client.callTool({ name: "codedroid_status", arguments: { device: entry.key } }, undefined, { timeout: CONNECT_TIMEOUT_MS });
          return JSON.parse(result.content?.[0]?.text ?? "{}");
        },
        { done: () => null, long: true },
      );
      const device = status.devices?.[0];
      if (device?.connected) {
        connected += 1;
        t.ok(`${c.bold(name)} connected.`);
      } else {
        failed.push(name);
        t.fail(`${c.bold(name)}: ${device?.problem ?? status.problem ?? "not connected."}`);
      }
    }
  } finally {
    await client.close();
  }
  return { connected, failed };
}

/**
 * Waits for a device on the signed-in account to come online (someone installing CodeDroid and
 * signing in on it now). True when one did within ACCOUNT_PHONE_WAIT_MS.
 */
async function waitForAccountPhone(t, account) {
  const { c } = t;
  t.body(`No device is on ${c.bold(account.email ?? "your account")} yet.`);
  t.body(`On the device, install CodeDroid from Google Play, sign in with that Google account and turn on Accessibility:`);
  t.body(`  ${c.cyan(PLAY_URL)}`);
  const deadline = Date.now() + ACCOUNT_PHONE_WAIT_MS;
  return t.spin(`Waiting for it here, up to 10 minutes ${c.dim("(Ctrl-C to stop)")}`, async () => {
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, ACCOUNT_PHONE_POLL_MS));
      if ((await fetchDevices(account)).some((d) => d.linked)) return true;
    }
    return false;
  }, { done: (found) => (found ? "A device joined the account." : null), long: true });
}

/**
 * Step 3's second half, and the end of `login`: lists the devices this computer reaches, asks
 * about each, connects, and offers to forget the pairings an earlier install left behind.
 * [reached] are hosts just set up over adb, connected without asking. Returns the next steps.
 */
export async function stepConnect(t, args, { daemonClient, reached = [], account = readAccount(), only = null, adbFound = false }) {
  const { c } = t;
  let listed = [];
  // The list is for the asking; a script connects to every device, and the daemon refreshes it itself.
  if (account && !account.fromEnv && t.interactive) {
    try {
      listed = await t.spin("Looking up your devices", () => fetchDevices(account), { done: () => null, failed: () => null });
    } catch (e) {
      t.warn(`Could not list the devices on your account: ${e.message}`);
    }
  }
  let hosts = readHosts();
  if (only) hosts = hosts.filter((h) => only.some((o) => String(deviceKey(o)) === String(deviceKey(h))));
  const reachedKeys = new Set(reached.map((h) => String(deviceKey(h))));
  if (!hosts.length) {
    // A device on adb that was not set up has its step already; with none, say how to get one.
    if (adbFound) return [];
    if (account && t.interactive && !args.yes && (await waitForAccountPhone(t, account))) return stepConnect(t, args, { daemonClient, reached, account, only });
    t.note(account ? "No device is on your account yet." : "No device to reach yet: not signed in, and none on USB.");
    return account ? [installStep(account)] : [installStep(null), `Sign this computer in with the same account: ${LOGIN_CMD}`];
  }
  const groups = groupPhones(hosts, { listed });
  const olderPairings = groups.flatMap((g) => g.older.filter((e) => !e.host.account));
  t.body(`${groups.length === 1 ? "One device" : `${groups.length} devices`}, ${groups.filter((g) => g.online).length} online:`);
  for (const group of groups) t.body(phoneLine(t, group));
  // Which to connect to: just-reached devices without asking, then each other device, one at a time.
  const candidates = groups.map((g) => g.main[0]);
  let chosen;
  if (args.yes || !t.interactive) {
    chosen = candidates;
  } else {
    chosen = [];
    for (const entry of candidates) {
      if (reachedKeys.has(entry.key)) {
        chosen.push(entry);
        continue;
      }
      const question = entry.online === false ? `${entry.model} is offline. Wait for it and connect anyway?` : `Connect to ${entry.model}?`;
      if (await t.confirm(question, { yes: entry.online !== false })) chosen.push(entry);
    }
  }
  const steps = [];
  if (!chosen.length) {
    t.note(`No device connected. Later: ${c.cyan("npx -y @codedroid/mcp connect")}`);
    steps.push(`Connect to a device: npx -y @codedroid/mcp connect`);
  } else {
    const { connected, failed } = await connectEach(t, chosen, { daemonClient });
    if (!connected) process.exitCode = 1;
    if (failed.length) steps.push(`Open CodeDroid on ${joinNames(failed)}, check it is online and signed in, then run: npx -y @codedroid/mcp connect`);
  }
  if (olderPairings.length && t.interactive && !args.yes) {
    const count = olderPairings.length === 1 ? "the older USB pairing" : `the ${olderPairings.length} older USB pairings`;
    if (await t.confirm(`Forget ${count}? They are left over from earlier installs.`)) {
      const keys = new Set(olderPairings.map((e) => e.key));
      saveHosts(readPairings().filter((h) => !keys.has(String(deviceKey(h)))));
      t.ok(`Forgot ${olderPairings.length === 1 ? "it" : "them"}.`);
    }
  } else if (olderPairings.length) {
    t.note(`Forget an older pairing with: npx -y @codedroid/mcp unpair <id>`);
  }
  t.blank();
  return steps;
}

function installStep(account) {
  return account
    ? `Install CodeDroid on your device, sign in as ${account.email ?? "this account"}, turn on Accessibility, and tap Allow when it asks to allow this computer:\n${PLAY_URL}`
    : `Install CodeDroid on your device, sign in with your Google account and turn on Accessibility:\n${PLAY_URL}`;
}

/** "A", "A and B", "A, B and C". */
function joinNames(names) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * How setup and login end: the steps left to do, numbered, then what to try. [problem] names what
 * went wrong when something did, so the heading says so.
 */
export function printNextSteps(t, steps, { title = "Setup complete", problem = null } = {}) {
  const { c, m } = t;
  t.outro(problem ? `${c.yellow(m.warn)} ${c.bold(title)}: ${problem}` : `${c.green(m.ok)} ${c.bold(title)}`);
  t.line();
  t.line(`   ${c.bold("Next steps")}`);
  let n = 0;
  const step = (text) => {
    n += 1;
    const [first, ...rest] = text.split("\n");
    t.line(`   ${c.bold(String(n))}. ${first}`);
    for (const line of rest) t.line(`      ${line}`);
  };
  for (const text of steps) step(text.replace(/: (npx -y @codedroid\/mcp [a-z]+( --yes)?)$/, (_, cmd) => `: ${c.cyan(cmd)}`));
  step("Try it. Ask your coding agent:");
  for (const prompt of TRY_PROMPTS) t.line(`        ${c.cyan(prompt)}`);
  step("Go further:");
  for (const [cmd, what] of GO_FURTHER) t.line(`        ${pad(c.cyan(cmd), 34)}${c.gray(what)}`);
  t.line();
  t.line(`   ${c.gray(`Docs: ${DOCS_URL}`)}`);
}

/**
 * The whole of `setup`. [code] pairs with the device showing it instead of setting devices up over
 * adb. Resolves when done; the exit code is set on the way.
 */
export async function runSetup(t, args, { daemonClient, code = null, allClients }) {
  const { c } = t;
  t.line();
  t.intro(`${c.bold("CodeDroid setup")} ${c.gray(`v${VERSION}`)}`);
  t.blank();
  const steps = [];
  try {
    steps.push(...(await stepClients(t, args, allClients ? { all: allClients } : {})));
  } catch (e) {
    if (!(e instanceof Stopped)) throw e;
    t.blank();
    t.outro(c.gray(`Stopped. Run it again any time: ${c.cyan(SETUP_CMD)}`));
    return;
  }
  const account = code ? readAccount() : await stepAccount(t, args);
  t.heading(3, "Devices");
  let reached = [];
  let only = null;
  let adbFound = false;
  if (code) {
    const host = await t.spin("Pairing with the device", () => pair(code, { server: args.server ?? DEFAULT_SERVER }), {
      done: (h) => `Paired with ${c.bold(h.device?.model ?? "the device")}.`,
    });
    reached = [host];
    only = [host];
  } else {
    const adb = await stepAdbPhones(t, args);
    reached = adb.reached;
    adbFound = adb.found;
    steps.push(...adb.steps);
  }
  steps.push(...(await stepConnect(t, args, { daemonClient, reached, account, only, adbFound })));
  printNextSteps(t, steps, process.exitCode ? { title: "Setup finished", problem: "something above needs fixing" } : {});
}

/** The end of `login`: connect to the account's devices, one by one. */
export async function finishLogin(t, args, { daemonClient, account }) {
  t.blank();
  t.heading(2, "Devices");
  const steps = await stepConnect(t, args, { daemonClient, account });
  printNextSteps(t, steps, process.exitCode ? { title: "Signed in", problem: "a device did not connect" } : { title: "Signed in" });
  // A login that signed in succeeded, whether or not a device is online now.
  process.exitCode = 0;
}

