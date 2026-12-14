// The small modules on their own: volume arithmetic, restart memory, flight recorder, and the
// queue and claims of amp.js with a stand-in for the device. Run: node test/units.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Amp, isMuteOffset } from "../com.awot.element-iv.sdPlugin/bin/amp.js";
import { FlightRecorder } from "../com.awot.element-iv.sdPlugin/bin/recorder.js";
import { Store } from "../com.awot.element-iv.sdPlugin/bin/store.js";
import { nextStep, parseTarget, preview } from "../com.awot.element-iv.sdPlugin/bin/volume.js";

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
  await rm(dir, { recursive: true });
  console.log("ok  store: survives a restart, skips needless writes, shrugs off a damaged file; of its two copies the newer one wins");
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

console.log("\nall unit checks passed");
process.exit(0);
