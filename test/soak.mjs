// Random use and random trouble, for as long as you like. Somebody turns the dial, presses keys
// and uses the amp itself, while the amp vanishes, hangs, is taken by Core, loses or garbles
// answers. After every command the safety rules are checked, and after every round, with the
// trouble gone, the deck has to show exactly what the amp has.
//
//   node test/soak.mjs [seconds = 120] [seed]
//
// A failure prints the seed and what was done; the same seed repeats the same choices.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MockStreamDeck, sleep } from "./rig/mock-streamdeck.mjs";
import { SimElement } from "./rig/sim-element.mjs";

const PLUGIN = path.resolve(process.env.PLUGIN ?? fileURLToPath(new URL("../com.awot.element-iv.sdPlugin", import.meta.url)));
const seconds = Number(process.argv[2] ?? 120);
const seed = Number(process.argv[3] ?? Math.floor(Math.random() * 1e9));

// mulberry32: small, and the same on every machine
let state = seed;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a, b) => a + Math.floor(random() * (b - a + 1));
const pick = (list) => list[int(0, list.length - 1)];

const CEILING = -6; // of the dial; the level key and the mode stay well below it
const START_CAP = -40; // headphones may not go live above this

const sim = new SimElement();
const deck = new MockStreamDeck(PLUGIN, await sim.listen());
await deck.start();
await writeFile(path.join(deck.pluginDir, "capabilities.json"), JSON.stringify({ schema: 2, firmware: sim.firmware, testedAt: "before", steps: [{ name: "before", ok: true }], caps: { partialUpdates: true, valueForm: "bare", audition: true } }));
deck.globalSettings = pick([{}, {}, { holdPort: true }, { pollSeconds: "2" }]);
sim.keepRemainder = random() < 0.5;
sim.replyDelayMs = int(5, 60);
sim.describeDelayMs = int(40, 250);

// ---- Rules that hold at every command ------------------------------------------------

const done = []; // what happened, for the report
const note = (what) => done.push(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s  ${what}`);
let broken = null;
const handle = sim.handle.bind(sim);
sim.handle = (cmd) => {
  const before = { output: sim.output, volume: { ...sim.volume } };
  const reply = handle(cmd);
  const rule = (ok, what) => {
    if (!ok) broken ??= `${what}  (${JSON.stringify(cmd)}; before: ${JSON.stringify(before)}, after: ${JSON.stringify(sim.volume)})`;
  };
  if (cmd.Action === "UpdateVolume") {
    rule(Math.abs(cmd.Delta) <= 10 && Number.isInteger(cmd.Delta * 2), "steps are at most 10 dB, in halves");
    if (cmd.Delta > 0) rule(sim.volume[cmd.OutputMode] <= CEILING, `nothing the deck does raises an output above ${CEILING} dB`);
  }
  if (before.output === "RCA" && sim.output === "Headphone") rule(before.volume.Headphone <= START_CAP, `headphones go live at ${START_CAP} dB or lower`);
  return reply;
};

// ---- The deck ------------------------------------------------------------------------

const started = Date.now();
await deck.launch();
const dial = deck.show("volume", { settings: { maxVolume: String(CEILING), step: "2" } });
const keys = {
  output: deck.show("output", { column: 0 }),
  input: deck.show("input", { column: 1 }),
  mute: deck.show("mute", { column: 2 }),
  loudness: deck.show("loudness", { column: 3 }),
  led: deck.show("led", { column: 0, row: 1 }),
  "dac-filter": deck.show("dac-filter", { column: 1, row: 1 }),
  profile: deck.show("profile", { column: 2, row: 1, settings: { profileId: "1" } }),
  mode: deck.show("scene", { column: 3, row: 1, settings: { sceneInput: "SPDIF", sceneOutput: "Headphone", sceneProfile: "0", sceneVolume: "-48", loudness: "ON" } }),
};
const level = deck.show("set-volume", { column: 4, settings: { target: "-35" } });

/** What the deck has to show for the state the amp is in. */
function expected() {
  const on = (cond) => (cond ? 1 : 0);
  const out = sim.output;
  const dsp = sim.settings.DSP[out];
  return {
    label: out === "RCA" ? "Speakers" : "Headphones",
    look: sim.muted[out] ? "muted" : "plain",
    value: `${sim.volume[out] > 0 ? "+" : ""}${sim.volume[out].toFixed(1)} dB`,
    output: on(out === "RCA"),
    input: on(sim.settings.General["Input Mode"] === "SPDIF"),
    mute: on(sim.muted[out]),
    loudness: on(dsp.Loudness.Enabled === "ON"),
    led: on(sim.settings.UI["LED Mode"] === "OFF"),
    "dac-filter": ["FAST ROLLOFF", "SLOW ROLLOFF", "MIN PHASE"].indexOf(sim.settings.DAC["DAC Filter"]),
    profile: on(sim.profiles[1].Active),
    mode: on(sim.settings.General["Input Mode"] === "SPDIF" && out === "Headphone" && sim.profiles[0].Active && sim.settings.DSP.Headphone.Loudness.Enabled === "ON"),
  };
}
function shown() {
  const strip = deck.strip(dial);
  return { label: strip.label, look: strip.look, value: strip.value, ...Object.fromEntries(Object.entries(keys).map(([k, h]) => [k, deck.keyState(h)])) };
}
const agrees = () => JSON.stringify(shown()) === JSON.stringify(expected());

// ---- What can happen -----------------------------------------------------------------

async function turn(ticks) {
  const ms = int(10, 80);
  note(`dial: ${ticks} ticks, one every ${ms} ms`);
  for (let i = 0; i < Math.abs(ticks); i++) {
    dial.rotate(Math.sign(ticks));
    await sleep(ms);
  }
}
const user = [
  () => turn(int(-12, 12)),
  () => (note("dial: press"), dial.press()),
  () => (note("strip: tap"), dial.tap()),
  () => {
    const name = pick(Object.keys(keys));
    note(`key: ${name}`);
    keys[name].keyDown();
  },
  () => {
    const name = pick(Object.keys(keys));
    note(`key: ${name}, twice`);
    keys[name].keyDown();
    setTimeout(() => keys[name].keyDown(), int(10, 300));
  },
  () => (note("key: set volume"), level.keyDown()),
];
const trouble = [
  () => (note("! unplugged"), sim.unplug({ readFails: random() < 0.5 })),
  () => (note("! plugged in"), sim.plug()),
  () => (note("! hangs"), (sim.silent = true)),
  () => (note("! answers again"), (sim.silent = false)),
  () => (note("! Core takes the port"), (sim.busy = true)),
  () => (note("! Core lets go"), (sim.busy = false)),
  () => (note("! loses an answer"), sim.dropReplies++),
  () => (note("! garbles an answer"), sim.truncateReplies++),
  () => (note("! computer wakes up"), deck.wakeUp()),
];

let rounds = 0;
let failure = null;
try {
  await deck.until(agrees, 8000, "the first readings");
  while (Date.now() - started < seconds * 1000) {
    rounds++;
    note(`--- round ${rounds}`);
    const rough = random() < 0.7;
    for (let i = int(2, 9); i > 0; i--) {
      await (rough && random() < 0.4 ? pick(trouble) : pick(user))();
      await sleep(pick([0, 20, 120, 300, 900, 2600]));
      assert.ok(deck.alive, `the plugin process ended: ${JSON.stringify(deck.exit)} ${deck.stderr.slice(-500)}`);
      assert.equal(broken, null);
    }
    note("trouble over");
    sim.plug();
    Object.assign(sim, { silent: false, busy: false, dropReplies: 0, truncateReplies: 0 });
    // Without sync the plugin cannot know what the amp did after the last answer it got, so a
    // reading is due, as it would be with the next touch of the deck.
    await sleep(4000);
    dial.tap();
    await deck.until(agrees, 40_000, "the deck to agree with the amp").catch((err) => {
      throw new Error(`${err.message}\n  shown:    ${JSON.stringify(shown())}\n  expected: ${JSON.stringify(expected())}`);
    });
    assert.equal(broken, null);
    // Somebody uses the amp itself while nobody is at the deck: often to somewhere loud, and
    // often the next thing is a turn up, which then has to know about it.
    if (random() < 0.75) {
      await sleep(600);
      const db = (random() < 0.6 ? int(-32, 6) : int(-120, 8)) / 2;
      note(`amp: knob to ${db} dB${random() < 0.5 ? (sim.pressKnob(), ", button pressed") : ""}`);
      sim.turnKnobTo(db);
      await sleep(3000);
      if (random() < 0.6) await turn(int(3, 12));
    }
  }
  assert.doesNotMatch(await deck.logText(), /uncaught|unhandled/i);
} catch (err) {
  failure = err;
}

if (failure) {
  const log = (await deck.logText()).trim().split("\n").slice(-25).map((l) => `  ${l.slice(0, 220)}`).join("\n");
  console.log(`FAIL  seed ${seed}, round ${rounds}: ${failure.message}\n\nwhat happened:\n  ${done.slice(-30).join("\n  ")}\n\nlog:\n${log}`);
} else {
  // How often the Mode key did each of the two things a press of it can do, by the plugin's own log.
  const log = await deck.logText();
  const times = (what) => log.split(what).length - 1;
  console.log(`ok    seed ${seed}: ${rounds} rounds, ${done.length} events, ${sim.log.length} commands, ${sim.opens} times connected, a mode set ${times("Mode: input ")} times and gone back from ${times("Mode: back to ")} times; no rule broken, deck and amp always agreed in the end`);
}
await deck.stop();
await sim.stop();
process.exit(failure ? 1 : 0);
