/**
 * The guided setup's phone list: one line per phone, online first, with the entries an earlier
 * install left behind folded under the phone that is online now.
 *
 * Run: node test/setup-cli.test.mjs
 */
import assert from "node:assert/strict";
import { groupPhones } from "../src/setup-cli.js";

const account = (id, model) => ({ server: "https://s", account: true, host_id: null, token: null, device: { id, model } });
const pairing = (id, model) => ({ server: "https://s", host_id: `h-${id}`, token: "t", device: { id, model } });

// ── two phones online, each with older entries; one phone offline with two entries ──
{
  const hosts = [
    account("moto-new", "moto g"),
    account("pixel-new", "Pixel 5"),
    account("dell-1", "Dell"),
    account("moto-old-1", "moto g"),
    pairing("dell-2", "Dell"),
    pairing("pixel-old", "Pixel 5"),
    pairing("moto-old-2", "moto g"),
  ];
  const listed = [
    { id: "moto-new", model: "moto g", linked: true, last_seen: "2026-12-08T11:00:00Z" },
    { id: "pixel-new", model: "Pixel 5", linked: true, last_seen: "2026-12-08T11:30:00Z" },
    { id: "dell-1", model: "Dell", linked: false, last_seen: "2026-12-01T00:00:00Z" },
    { id: "moto-old-1", model: "moto g", linked: false },
  ];
  const groups = groupPhones(hosts, { listed, now: Date.parse("2026-12-08T12:00:00Z") });
  assert.deepEqual(
    groups.map((g) => ({ model: g.model, online: g.online, main: g.main.map((e) => e.key), older: g.older.map((e) => e.key) })),
    [
      { model: "Pixel 5", online: true, main: ["pixel-new"], older: ["pixel-old"] },
      { model: "moto g", online: true, main: ["moto-new"], older: ["moto-old-1", "moto-old-2"] },
      { model: "Dell", online: false, main: ["dell-1"], older: ["dell-2"] },
    ],
    "online phones first, the one seen last first among them, then each phone's older entries folded",
  );
  assert.equal(groups[0].main[0].lastSeen, "2026-12-08T11:30:00Z");
  assert.equal(groups[2].main[0].online, false, "an account phone the server says is not linked is offline");
  assert.equal(groups[2].older[0].online, null, "a pairing's phone is not known to be online or offline");
  assert.equal(groups[1].older[1].host.account, undefined, "an older pairing is told from an older account entry");
}

// ── a pairing alone, and a phone on adb: nothing to fold ──
{
  const groups = groupPhones([pairing("p1", "Tab"), { ...pairing("p2", "Tab"), serial: "ABC" }], {});
  assert.deepEqual(groups.map((g) => ({ model: g.model, online: g.online, main: g.main.map((e) => e.key), older: g.older.map((e) => e.key) })), [
    { model: "Tab", online: true, main: ["p2"], older: ["p1"] },
  ]);
}

// ── no phones ──
assert.deepEqual(groupPhones([], {}), []);

console.log("setup-cli.test.mjs: ALL PASS");
