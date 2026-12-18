// The small modules on their own: volume arithmetic, restart memory, flight recorder, and the
// queue and claims of amp.js with a stand-in for the device. Run: node test/units.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Amp, isMuteOffset } from "../com.awot.element-iv.sdPlugin/bin/amp.js";
import { addChanges, inUse, isAlive, isEmptyHome, leadsBack, setsOnlyALevel } from "../com.awot.element-iv.sdPlugin/bin/home.js";
import { FlightRecorder } from "../com.awot.element-iv.sdPlugin/bin/recorder.js";
import { RETRY_PAUSES_MS, Store } from "../com.awot.element-iv.sdPlugin/bin/store.js";
import { MODES_PAGE, MODES_PROFILE, MODES_PROFILE_NAME } from "../com.awot.element-iv.sdPlugin/bin/modes-page.js";
import { nextStep, parseTarget, preview } from "../com.awot.element-iv.sdPlugin/bin/volume.js";
import { buildProfile, NO_PAGE, PAGE_ID, PLUS_MODEL, PROFILE_ID, unzip } from "./make-profile.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// ---- volume.js ---------------------------------------------------------------------
{
  assert.equal(nextStep(-40, 6, 0), 6);
  assert.equal(nextStep(-3, 8, 0), 3, "stops at the ceiling");
  assert.equal(nextStep(5, 3, 0), 0, "above the ceiling: no further up");
  assert.equal(nextStep(5, -3, 0), -3, "but down");
  assert.equal(nextStep(-20, 25, 0), 10, "10 dB per command");
  assert.equal(nextStep(-125, -10, 0), -2.5, "stops at the floor");
  for (const unknown of [null, undefined, NaN]) assert.equal(nextStep(unknown, 5, 0), 0, "never a step from an unknown level");
  assert.equal(preview(null, 5, 0), null);

  // Whatever the level, the turn and the ceiling: no step goes above the ceiling, and the steps add up to the preview.
  const half = (a, b) => Math.round((a + Math.random() * (b - a)) * 2) / 2 + 0;
  for (let i = 0; i < 20_000; i++) {
    const start = half(-127.5, 14), want = half(-60, 60), ceiling = half(-60, 14);
    let level = start, left = want;
    for (let d; (d = nextStep(level, left, ceiling)) !== 0; left -= d) {
      assert.ok(Math.abs(d) <= 10 && Number.isInteger(d * 2));
      level += d;
      assert.ok(d < 0 || level <= ceiling, `${start} + ${want} with ceiling ${ceiling}: ${level}`);
      assert.ok(level >= -127.5);
    }
    assert.equal(level, preview(start, want, ceiling), `${start} + ${want} with ceiling ${ceiling}`);
  }

  for (const [text, level] of [["-45", -45], ["45", -45], ["−45", -45], [" -42,5 ", -42.5], ["-42.7", -42.5], ["0", 0], [-30, -30]]) assert.equal(parseTarget(text), level, String(text));
  assert.ok(Object.is(parseTarget("0"), 0), "0, not -0");
  for (const text of ["", "loud", "-", undefined, null, "-200"]) assert.equal(parseTarget(text), null, String(text));
  console.log("ok  volume: steps never cross the ceiling and add up to what the strip shows; targets are attenuation");
}

// ---- store.js ----------------------------------------------------------------------
{
  const dir = await mkdtemp(path.join(os.tmpdir(), "store-"));
  const file = path.join(dir, "state.json");
  const a = await new Store(file).load();
  assert.equal(a.get("x", "none"), "none");
  a.set("x", 1);
  a.set("y", { Headphone: -12 });
  await a.set("x", 2);
  const b = await new Store(file).load();
  assert.deepEqual([b.get("x"), b.get("y")], [2, { Headphone: -12 }]);
  const before = await readFile(file, "utf8");
  await writeFile(file, before + " ");
  await b.set("y", { Headphone: -12 });
  assert.equal(await readFile(file, "utf8"), before + " ", "an unchanged value is not written again");
  await writeFile(file, '{"x":');
  assert.equal((await new Store(file).load()).get("x", "none"), "none", "a damaged file counts as empty");

  // The same facts are also kept in the Stream Deck app's settings; of the two copies the one changed more often wins.
  const fresh = (name) => new Store(path.join(dir, name)).load(); // as after an update: the plugin's folder is new
  const c = await fresh("c.json");
  assert.equal(c.meet(undefined), "same", "nothing here, nothing there");
  assert.equal(c.meet({ rev: 3, x: 5, y: { Headphone: -12 } }), "theirs");
  assert.deepEqual([c.get("x"), c.get("y")], [5, { Headphone: -12 }]);
  await c.written();
  assert.equal((await fresh("c.json")).get("x"), 5, "and it is in the file from then on");
  assert.equal(c.meet({ rev: 3, x: 5, y: { Headphone: -12 } }), "same");
  const told = [];
  c.onChange = () => told.push(c.snapshot);
  await c.set("x", 6);
  await c.set("x", 6);
  assert.deepEqual(told, [{ rev: 4, x: 6, y: { Headphone: -12 } }], "a change is passed on, once");
  assert.equal(c.meet({ rev: 3, x: 5 }), "ours", "a settings panel wrote back what it had seen earlier");
  assert.equal(c.get("x"), 6);
  for (const nonsense of [undefined, null, "text", 7, [], { x: 9 }, { rev: "9", x: 9 }]) assert.equal(c.meet(nonsense), "ours", JSON.stringify(nonsense));
  assert.equal(c.get("x"), 6);
  const copy = c.snapshot;
  copy.y.Headphone = 0;
  assert.equal(c.get("y").Headphone, -12, "a snapshot is a copy");

  // A file from before 1.9 has no count; what it holds still goes to the app.
  await writeFile(path.join(dir, "old.json"), '{"ledOnMode":"WITH SCREEN"}');
  const old = await fresh("old.json");
  assert.equal(old.meet(undefined), "ours");
  assert.deepEqual(old.snapshot, { rev: 1, ledOnMode: "WITH SCREEN" });
  console.log("ok  store: survives a restart, skips needless writes, shrugs off a damaged file; of its two copies the newer one wins");

  // Windows refuses to replace a file that another program has open at that moment. That is tried again.
  const refused = (code) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
  /** File operations whose rename fails `times` times with `code` before it goes through. */
  const reluctant = (times, code = "EPERM") => {
    const io = { tries: 0, left: times, readFile, writeFile, rename: async (from, to) => (io.tries++, io.left-- > 0 ? Promise.reject(refused(code)) : rename(from, to)) };
    return io;
  };
  const instantly = [0, 0, 0];

  const scanned = reluctant(3);
  const d = new Store(path.join(dir, "d.json"), { io: scanned, pauses: instantly });
  await d.set("x", 1);
  assert.equal(scanned.tries, 4, "three refusals, and then it went through");
  assert.equal((await fresh("d.json")).get("x"), 1);

  // Refused every time, it fails after as many tries as there are pauses and one. What was to be
  // written is not lost for that: it is known, it has gone to the app, and the next write takes it along.
  const locked = reluctant(Infinity, "EBUSY");
  const e = new Store(path.join(dir, "e.json"), { io: locked, pauses: instantly });
  const passedOn = [];
  e.onChange = () => passedOn.push(e.snapshot);
  await assert.rejects(e.set("x", 1), { code: "EBUSY" });
  assert.equal(locked.tries, 4);
  assert.equal(e.get("x"), 1);
  assert.deepEqual(passedOn, [{ rev: 1, x: 1 }]);
  locked.left = 0; // whoever had it has let go
  await e.set("y", 2);
  const later = await fresh("e.json");
  assert.deepEqual([later.get("x"), later.get("y")], [1, 2]);

  // What is wrong for good is not tried again: it would be wrong again.
  for (const code of ["ENOSPC", "ENOENT", null]) {
    const broken = reluctant(1, code);
    await assert.rejects(new Store(path.join(dir, "f.json"), { io: broken, pauses: instantly }).set("x", 1));
    assert.equal(broken.tries, 1, String(code));
  }
  // With no pauses to go by there is one try, as there was before any of this.
  const once = reluctant(1);
  await assert.rejects(new Store(path.join(dir, "g.json"), { io: once, pauses: [] }).set("x", 1), { code: "EPERM" });
  assert.equal(once.tries, 1);
  // A key press waits for the write, so all the waiting together has to stay short.
  assert.ok(RETRY_PAUSES_MS.length >= 3 && RETRY_PAUSES_MS.reduce((sum, ms) => sum + ms, 0) < 500, `the pauses add up to ${RETRY_PAUSES_MS.reduce((sum, ms) => sum + ms, 0)} ms`);
  // And for real, with the pauses it has: refused twice, written the third time.
  const real = reluctant(2, "EACCES");
  await new Store(path.join(dir, "h.json"), { io: real }).set("x", 7);
  assert.equal((await fresh("h.json")).get("x"), 7);
  await rm(dir, { recursive: true });
  console.log("ok  store: a write that Windows refuses for the moment is tried again a few times, and what is wrong for good is not");
}

// ---- recorder.js -------------------------------------------------------------------
{
  const lines = [];
  const log = { debug: (t) => lines.push(`D ${t}`), info: (t) => lines.push(`I ${t}`), warn() {}, error() {} };
  const r = new FlightRecorder(log, { size: 3, minGapMs: 50 });
  for (const t of ["one", "two", "three", "x".repeat(5000)]) r.debug(t);
  assert.equal(lines.length, 0, "nothing written while all is well");
  r.dump();
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes("one") && lines[0].includes("two") && lines[0].includes("(5000 characters)") && lines[0].length < 900);
  r.debug("four");
  r.dump();
  assert.equal(lines.length, 1, "not again right away");
  await sleep(60);
  r.dump();
  assert.ok(lines[1].includes("four"));
  r.verbose = true;
  r.debug("five");
  assert.equal(lines[2], "D five");
  console.log("ok  recorder: silent until a failure, then the last messages, shortened");
}

// ---- amp.js ------------------------------------------------------------------------
{
  const device = Object.assign(new EventEmitter(), { describe: async () => ({ Firmware: "x", Configuration: { General: { "Output Mode": { Elements: ["RCA", "Headphone"], Current: "RCA" } }, UI: { A: { Elements: ["OFF", "ON"], Current: "OFF" } } } }) });
  const amp = new Amp(device, quiet);

  // The queue: in order, one at a time, and a failure does not stop it.
  const order = [];
  const job = (name, ms, fail) => amp.exclusive(async () => {
    order.push(`${name} begins`);
    await sleep(ms);
    order.push(`${name} ends`);
    if (fail) throw new Error(name);
  });
  const results = await Promise.allSettled([job("a", 30), job("b", 5, true), job("c", 1)]);
  assert.deepEqual(order, ["a begins", "a ends", "b begins", "b ends", "c begins", "c ends"]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);

  // Claims: over the reading, the newest wins, and when the last is gone the reading shows.
  await amp.readConfig();
  const A = ["UI", "A"];
  assert.equal(amp.shown(A), "OFF");
  const first = amp.claim(), second = amp.claim();
  first.show(A, "ON");
  assert.equal(amp.shown(A), "ON");
  second.show(A, "OFF");
  first.show(A, "ON"); // the older request learns something new; the display stays with the newer one
  assert.equal(amp.shown(A), "OFF");
  first.release();
  assert.equal(amp.shown(A), "OFF");
  second.show(A, "ON");
  assert.equal(amp.shown(A), "ON");
  second.release();
  second.release();
  assert.equal(amp.shown(A), "OFF", "back to the reading");
  const moved = amp.claim();
  moved.show(["General", "Output Mode"], "Headphone");
  assert.deepEqual([amp.shownOutput, amp.activeOutput], ["Headphone", "RCA"], "shown at once, acted on only when true");
  moved.show(A, "ON"); // a claim stands for one setting at a time
  assert.deepEqual([amp.shownOutput, amp.shown(A)], ["RCA", "ON"]);
  moved.release();

  assert.deepEqual([undefined, null, 0, -12, -127.5].map(isMuteOffset), [false, false, false, false, true]);
  console.log("ok  amp: operations run one after the other; claims cover readings without touching them");
}
{
  // The amp's last answer and its port closing can fall into the same millisecond. The answer
  // came first, so the amp is gone. The clock stands still here, so that they do.
  const clock = Date.now;
  const now = clock();
  Date.now = () => now;
  try {
    const device = new EventEmitter();
    const amp = new Amp(device, quiet);
    device.emit("answered");
    device.emit("disconnected");
    await sleep(900);
    assert.equal(amp.error?.code, "NOT_FOUND");
  } finally {
    Date.now = clock;
  }
  console.log("ok  amp: a port that closes in the millisecond of the last answer still counts as gone");
}

// ---- home.js -----------------------------------------------------------------------
{
  // The user's own setup: headphones on USB, the speakers waiting at -20 with loudness on.
  const desk = {
    output: "Headphone", input: "USB", led: true,
    outputs: { Headphone: { profileId: "1", level: -25, loudness: false, crossfeed: false }, RCA: { profileId: "3", level: -20, loudness: true, crossfeed: false } },
  };
  const change = (setup, top = {}, perOutput = {}) => ({ ...setup, ...top, outputs: Object.fromEntries(Object.entries(setup.outputs).map(([o, v]) => [o, { ...v, ...(perOutput[o] ?? {}) }])) });
  const parts = (p = {}) => ({ input: null, output: null, profileId: null, target: null, switches: [], ...p });
  const game = parts({ input: "SPDIF", output: "RCA" });
  const partsOf = (via) => via; // here a mode is remembered as its parts

  // What a mode changed is remembered, and nothing else.
  const atGame = change(desk, { output: "RCA", input: "SPDIF" });
  const one = addChanges(null, desk, atGame, game);
  assert.deepEqual(one, { output: "Headphone", input: "USB", outputs: { Headphone: { level: -25 }, RCA: {} }, via: game }, "the output that was left keeps its level, though it did not change");
  assert.equal(isEmptyHome(one), false);

  // Of several modes in a row the earliest value is the one from before.
  const atMovies = change(atGame, { led: false }, { RCA: { loudness: false, level: -35 } });
  const atMusic = change(atMovies, { output: "Headphone", input: "USB" }, { Headphone: { profileId: "0", level: -40, crossfeed: true } });
  const music = parts({ input: "USB", output: "Headphone", profileId: "0" });
  const three = addChanges(addChanges(one, atGame, atMovies, parts({ switches: [{ name: "led", on: false }] })), atMovies, atMusic, music);
  assert.deepEqual(three, {
    output: "Headphone", input: "USB", led: true,
    outputs: { Headphone: { profileId: "1", level: -25, crossfeed: false }, RCA: { level: -20, loudness: true } },
    via: music,
  }, "not the speakers and the optical input that Music found, and -25, not the -40 of the mode before");

  // A level nobody has asked the amp for is not remembered; an output without an active profile has none to go back to.
  const unknown = change(desk, {}, { Headphone: { level: null } });
  assert.equal(addChanges(null, unknown, change(unknown, { output: "RCA" }), game).outputs.Headphone.level, undefined);
  assert.equal(addChanges(null, desk, unknown, game).outputs.Headphone.level, undefined);
  const bare = change(desk, {}, { RCA: { profileId: null } });
  assert.equal(isEmptyHome(addChanges(null, bare, change(bare, {}, { RCA: { profileId: "3" } }), parts({ profileId: "3" }))), true);
  assert.equal(isEmptyHome(addChanges(null, desk, desk, game)), true, "a mode that changed nothing leaves nothing to go back to");
  assert.deepEqual([null, undefined, {}, { outputs: {} }, { via: game, outputs: { RCA: {} } }].map(isEmptyHome), [true, true, true, true, true]);

  // It leads back only while the amp is as the last mode left it.
  assert.equal(isAlive(one, atGame, partsOf), true);
  assert.equal(isAlive(one, change(atGame, {}, { RCA: { level: -31, loudness: false } }), partsOf), true, "nothing the mode sets");
  assert.equal(isAlive(one, change(atGame, { input: "USB" }), partsOf), false, "set by hand since");
  assert.equal(isAlive({ ...one, via: undefined }, atGame, partsOf), false, "without the mode it came from, no telling");
  assert.equal(isAlive(addChanges(null, desk, desk, game), atGame, partsOf), false);

  // Which modes are in use.
  assert.equal(inUse(game, atGame), true);
  assert.equal(inUse(game, desk), false);
  assert.equal(inUse(parts(), desk), false, "a mode that sets nothing is never in use");
  assert.equal(inUse(game, { ...atGame, output: undefined }), false, "nothing read yet");
  assert.equal(inUse(parts({ profileId: 3 }), desk), true, "the speakers' own profile, whichever output is live; a number or text");
  assert.equal(inUse(parts({ profileId: "0" }), desk), false);
  const night = parts({ output: "Headphone", target: -45, switches: [{ name: "loudness", on: true }, { name: "led", on: false }] });
  const atNight = change(desk, { led: false }, { Headphone: { loudness: true, level: -30 } });
  assert.equal(inUse(night, atNight), true, "the level does not count");
  assert.equal(inUse(night, change(atNight, { led: true })), false);
  assert.equal(inUse(parts({ switches: [{ name: "loudness", on: true }] }), desk), false, "loudness of the live output: the headphones'");
  assert.equal(inUse(parts({ output: "RCA", switches: [{ name: "loudness", on: true }] }), change(desk, { output: "RCA" })), true);
  // A mode that is only a level is in use at that level, on the output that is live.
  const quiet52 = parts({ target: -52 });
  assert.equal(setsOnlyALevel(quiet52), true);
  assert.equal(setsOnlyALevel(night), false);
  assert.deepEqual([-52, -51.5, null].map((level) => inUse(quiet52, change(desk, {}, { Headphone: { level } }))), [true, false, false]);
  assert.equal(inUse(quiet52, change(desk, {}, { RCA: { level: -52 } })), false, "the speakers are not live");
  console.log("ok  home: what modes changed is remembered from before the first of them, and leads back until something is set by hand");

  // The level that the last mode put its own in place of is kept apart, and only for that mode.
  const nightOn = parts({ target: -45, switches: [{ name: "led", on: false }] });
  const atQuiet = change(desk, { led: false }, { Headphone: { level: -45 } });
  const first = addChanges(null, desk, atQuiet, nightOn, true);
  assert.deepEqual(first.own, { output: "Headphone", level: -25 });
  assert.equal(first.outputs.Headphone.level, -25, "and among what was changed, like everything else");
  const optical = parts({ input: "SPDIF" });
  const second = addChanges(first, atQuiet, change(atQuiet, { input: "SPDIF" }), optical);
  assert.equal(second.own, undefined, "the next mode has no level: gone");
  assert.equal(second.outputs.Headphone.level, -25, "the rest stays");
  assert.equal(addChanges(null, atQuiet, change(atQuiet, { led: true }), nightOn, true).own, undefined, "it found the output at its level");
  const onSpeakers = change(desk, { output: "RCA" });
  assert.equal(addChanges(null, onSpeakers, change(desk, {}, { Headphone: { level: -40 } }), parts({ output: "Headphone" })).own, undefined, "turned down because they came on, by a mode without a level");
  assert.deepEqual(addChanges(null, desk, change(onSpeakers, {}, { RCA: { level: -30 } }), parts({ output: "RCA", target: -30 }), true).own, { output: "RCA", level: -20 }, "it is for the output the mode ends on");
  assert.equal(addChanges(null, unknown, change(desk, {}, { Headphone: { level: -45 } }), nightOn, true).own, undefined, "a level nobody had asked for");

  // A press leads back only when it would find nothing to set.
  const day = parts({ output: "RCA", target: -25 });
  const dark = parts({ output: "RCA", target: -45 });
  const plain = parts({ output: "RCA" });
  const atDay = change(desk, { output: "RCA" }, { RCA: { level: -25 } });
  const fromDay = addChanges(null, change(desk, { output: "RCA" }), atDay, { ...day }, true);
  assert.equal(inUse(day, atDay) && inUse(dark, atDay) && inUse(plain, atDay), true, "all three lit: the level does not count for that");
  assert.equal(leadsBack(day, fromDay, atDay, partsOf), true);
  assert.equal(leadsBack(dark, fromDay, atDay, partsOf), false, "it has its level to set");
  assert.equal(leadsBack(plain, fromDay, atDay, partsOf), true, "it has nothing to set");
  const turned = change(atDay, {}, { RCA: { level: -31.5 } });
  assert.equal(leadsBack(day, fromDay, turned, partsOf), true, "the mode set last leads back from wherever the dial is");
  assert.equal(leadsBack(dark, fromDay, turned, partsOf), false);
  assert.equal(leadsBack(dark, fromDay, change(atDay, {}, { RCA: { level: -45 } }), partsOf), true, "at its level it has nothing to set either");
  assert.equal(leadsBack(dark, fromDay, change(atDay, {}, { RCA: { level: null } }), partsOf), false, "a level nobody has asked for is not at any level");
  assert.equal(leadsBack(day, null, atDay, partsOf), false, "nothing to go back to");
  assert.equal(leadsBack(day, fromDay, desk, partsOf), false, "not in use");
  // The same mode on another key, with its switches in another order, is the mode that was set last.
  const two = parts({ target: -40, switches: [{ name: "loudness", on: true }, { name: "led", on: false }] });
  const twoAgain = parts({ target: -40, switches: [{ name: "led", on: false }, { name: "loudness", on: true }] });
  const atTwo = change(desk, { led: false }, { Headphone: { loudness: true, level: -40 } });
  const fromTwo = addChanges(null, desk, atTwo, two, true);
  assert.equal(leadsBack(twoAgain, fromTwo, change(atTwo, {}, { Headphone: { level: -33 } }), partsOf), true);
  assert.equal(leadsBack({ ...twoAgain, target: -41 }, fromTwo, change(atTwo, {}, { Headphone: { level: -33 } }), partsOf), false, "another level: another mode");
  console.log("ok  home: the last mode's own level is kept apart, and a press leads back only when it would find nothing to set");
}

// ---- modes-page.js and the profile it comes in ------------------------------------
{
  const pluginDir = path.resolve(import.meta.dirname, "../com.awot.element-iv.sdPlugin");
  const manifest = JSON.parse((await readFile(path.join(pluginDir, "manifest.json"), "utf8")).replace(/^\uFEFF/, ""));
  // The manifest lists the profile by the name the Modes key asks for, and the file is there.
  assert.deepEqual(manifest.Profiles, [{ Name: MODES_PROFILE, DeviceType: 7, Readonly: false, DontAutoSwitchWhenInstalled: false, AutoInstall: false }]);
  const { file, bytes } = await buildProfile(pluginDir);
  assert.equal(file, path.join(pluginDir, `${MODES_PROFILE}.streamDeckProfile`));
  assert.equal(Buffer.compare(await readFile(file), bytes), 0, "the profile file is what make-profile.mjs writes now: run node test/make-profile.mjs");
  assert.ok((await stat(path.join(pluginDir, "imgs/actions/page/modes-titled.png"))).isFile());

  // The layout of a Stream Deck 7 export, in its order: without package.json and Profiles/ the app makes an empty page.
  const files = unzip(bytes);
  const root = `Profiles/${PROFILE_ID.toUpperCase()}.sdProfile`;
  const page = `${root}/Profiles/${PAGE_ID.toUpperCase()}`;
  assert.deepEqual([...files.keys()], ["package.json", "Profiles/", `${root}/`, `${root}/manifest.json`, `${root}/Profiles/`, `${page}/`, `${page}/Images/`, `${page}/manifest.json`]);
  const read = (name) => JSON.parse(files.get(name).toString("utf8"));
  const pkg = read("package.json");
  assert.deepEqual([pkg.DeviceModel, pkg.FormatVersion, pkg.RequiredPlugins], [PLUS_MODEL, 1, [manifest.UUID]]);
  const top = read(`${root}/manifest.json`);
  assert.deepEqual(top, { Device: { Model: PLUS_MODEL, UUID: "" }, Name: MODES_PROFILE_NAME, Pages: { Current: NO_PAGE, Default: PAGE_ID, Pages: [PAGE_ID] }, Version: "3.0" });
  const [keypad, encoder] = read(`${page}/manifest.json`).Controllers;
  assert.deepEqual([keypad.Type, encoder.Type], ["Keypad", "Encoder"]);
  const placed = { keys: keypad.Actions, dials: encoder.Actions };
  const actionIds = new Set();
  for (const [group, specs] of Object.entries(MODES_PAGE)) {
    assert.deepEqual(Object.keys(placed[group]), Object.keys(specs), group);
    for (const [at, spec] of Object.entries(specs)) {
      const a = placed[group][at];
      const inManifest = manifest.Actions.find((m) => m.UUID === a.UUID);
      assert.ok(inManifest, `${a.UUID}: an action of the plugin`);
      assert.ok(inManifest.Controllers.includes(group === "keys" ? "Keypad" : "Encoder"), `${a.UUID} fits where it is`);
      assert.deepEqual([a.UUID, a.Name, a.Settings, a.Plugin], [spec.action, inManifest.Name, spec.settings, { Name: manifest.Name, UUID: manifest.UUID, Version: manifest.Version }]);
      assert.match(a.ActionID, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      actionIds.add(a.ActionID);
    }
  }
  assert.equal(actionIds.size, 2, "every action has an id of its own");
  assert.deepEqual(placed.keys["0,0"].Settings, { to: "back", title: "Back" }, "Back at the top left");
  console.log("ok  modes page: listed in the manifest, written in the layout of a Stream Deck export, up to date");
}

console.log("\nall unit checks passed");
process.exit(0);
