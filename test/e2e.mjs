// End-to-end checks: the real plugin process, started the way the Stream Deck app starts it,
// between a mock app (rig/mock-streamdeck.mjs) and a simulated Element IV (rig/sim-element.mjs).
//
//   node test/e2e.mjs              all of them, a few at a time (about two minutes)
//   node test/e2e.mjs mute         only those with "mute" in the name
//   PLUGIN=path node test/e2e.mjs  another build of the plugin folder

import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MockStreamDeck, sleep } from "./rig/mock-streamdeck.mjs";
import { SimElement } from "./rig/sim-element.mjs";

const PLUGIN = path.resolve(process.env.PLUGIN ?? fileURLToPath(new URL("../com.awot.element-iv.sdPlugin", import.meta.url)));
const PRODUCT = "JDS Labs Element IV";
const PAUSE = 3000; // longer than a reading counts as current (FRESH_MS in amp.js)
const AT_ONCE = 80; // ms; "before the amp can have answered"
const MODE = "scene"; // the Mode key's id: it was called Scene until 1.7.2, and keys made then have to go on working

const checks = [];
/** check(name, [{ fresh: true } = no self-test result yet,] run) */
const check = (name, ...rest) => checks.push({ name, run: rest.pop(), options: rest[0] ?? {} });

/** Waits until the deck shows its first readings. */
async function ready(deck, dial, text = "-30.0 dB") {
  await deck.until(() => deck.strip(dial).value === text, 6000, `"${text}" on the strip`);
}
const released = (deck, sim) => deck.until(() => sim.openHandles === 0, 20_000, "the port to be released");
const offset = (sim, out) => sim.settings.DSP[out]["Output Offset"].Offset;
/** A JSON file the plugin writes, or null while it is missing or half written. */
const json = (deck, name) => readFile(path.join(deck.pluginDir, name), "utf8").then(JSON.parse).catch(() => null);
const actions = (sim, from = 0) => sim.log.slice(from).map((e) => e.cmd.Action);
/** The image a key shows for one of its states, as it was sent to the app. */
const image = (key, state) => key.sent().findLast((m) => m.event === "setImage" && m.payload.state === state)?.payload.image;
/** One of the plugin's own pictures, in the form in which it is sent to the app. */
const picture = async (file) => `data:image/png;base64,${(await readFile(path.join(PLUGIN, "imgs/actions", file))).toString("base64")}`;
/** Every label a key has been given, blank ones left out. */
const words = (key) => key.sent().filter((m) => m.event === "setTitle").map((m) => m.payload.title.trim()).filter(Boolean);

// ---- Volume ----------------------------------------------------------------------

check("volume: the ceiling holds against the amp's real level after its knob was turned up", async ({ sim, deck }) => {
  sim.settings.General["Output Mode"] = "Headphone";
  await deck.launch();
  const dial = deck.show("volume", { settings: { maxVolume: "0" } });
  await ready(deck, dial, "-40.0 dB");
  await sleep(PAUSE);
  sim.turnKnobTo(-3);
  dial.rotate(8);
  await deck.until(() => sim.volume.Headphone === 0, 4000, "0 dB");
  await sleep(600);
  assert.equal(sim.peak.Headphone, 0, "never above the ceiling, not even for a moment");
  await ready(deck, dial, "0.0 dB");
});

check("volume: a level above the ceiling is not raised, and can be turned down", async ({ sim, deck }) => {
  sim.volume.RCA = 5;
  await deck.launch();
  const dial = deck.show("volume", { settings: { maxVolume: "-10" } });
  await ready(deck, dial, "+5.0 dB");
  dial.rotate(3);
  await sleep(900);
  assert.equal(sim.volume.RCA, 5);
  dial.rotate(-2);
  await deck.until(() => sim.volume.RCA === 3, 3000, "+3 dB");
});

check("volume: the dial drives the output the amp's own button selected", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  await ready(deck, dial);
  await sleep(PAUSE);
  sim.pressKnob(); // speakers → headphones on the amp itself
  dial.rotate(-5);
  await deck.until(() => sim.volume.Headphone === -45, 4000, "the headphones at -45 dB");
  assert.equal(sim.volume.RCA, -30, "the speakers are left alone");
  assert.equal(deck.strip(dial).label, "Headphones");
});

check("volume: a tap re-reads which output is live, its level and whether it is muted", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  await ready(deck, dial);
  sim.pressKnob();
  sim.settings.DSP.Headphone["Output Offset"].Offset = -127.5;
  dial.tap();
  const strip = () => { const { label, value, look } = deck.strip(dial); return [label, value, look].join(", "); };
  assert.equal(strip(), "Speakers, -30.0 dB, plain");
  await deck.until(() => strip() === "Headphones, -40.0 dB, muted", 4000, "the new reading").catch((err) => assert.fail(`${err.message}; strip: ${strip()}`));
});

check("volume: the strip follows the hand at once and never jumps back during a turn", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  await ready(deck, dial);
  await released(deck, sim);
  const from = deck.sent.length;
  const t = dial.rotate(-1);
  const first = await deck.waitFor((m) => m.event === "setFeedback" && m.payload.value?.value === "-31.0 dB", 2000, "the first tick", from);
  assert.ok(first.t - t < AT_ONCE, `shown after ${first.t - t} ms`);
  const before = sim.log.length;
  for (let i = 0; i < 29; i++) {
    await sleep(25);
    dial.rotate(-1);
  }
  await deck.until(() => sim.volume.RCA === -60, 5000, "-60 dB");
  await sleep(500);
  const shown = deck.sent.slice(from).filter((m) => m.event === "setFeedback" && m.payload.value).map((m) => parseFloat(m.payload.value.value));
  assert.ok(shown.every((v, i) => i === 0 || v <= shown[i - 1]), `levels shown: ${shown.join(" ")}`);
  assert.equal(shown.at(-1), -60);
  const steps = actions(sim, before).filter((a) => a === "UpdateVolume").length;
  assert.ok(steps <= 9, `30 ticks took ${steps} commands`);
});

check("volume: turning on against the ceiling is not saved up; the first tick back is heard", async ({ sim, deck }) => {
  sim.volume.RCA = -4;
  await deck.launch();
  const dial = deck.show("volume");
  await ready(deck, dial, "-4.0 dB");
  for (let i = 0; i < 25; i++) {
    dial.rotate(1);
    await sleep(30);
  }
  await deck.until(() => sim.volume.RCA === 0, 3000, "the ceiling");
  for (let i = 0; i < 10; i++) {
    dial.rotate(1);
    await sleep(30);
  }
  dial.rotate(-1);
  await deck.until(() => sim.volume.RCA === -1, 2000, "-1 dB right away");
});

check("volume: turning up is not carried over to an output that goes live in the middle of the turn", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume", { settings: { step: "3" } });
  const key = deck.show("output", { column: 1 });
  await ready(deck, dial);
  dial.rotate(7); // +21 dB: takes three commands
  await sleep(30);
  key.keyDown(); // speakers → headphones, queued after the first of them
  await deck.until(() => sim.output === "Headphone", 5000, "the headphones to be live");
  await sleep(1500);
  assert.equal(sim.peak.Headphone, -40, "the rest of the turn was meant for the speakers");
  assert.ok(sim.volume.RCA > -30 && sim.volume.RCA < -9);
  assert.equal(deck.strip(dial).value, "-40.0 dB");
  // Turned down instead, the rest is welcome: quieter is never wrong.
  dial.rotate(-7);
  await deck.until(() => sim.volume.Headphone === -61, 3000, "-61 dB");
});

check("volume: turning up while the amp cannot be reached does not come all at once later", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  await ready(deck, dial);
  await released(deck, sim);
  sim.unplug();
  dial.rotate(1);
  await deck.until(() => deck.strip(dial).value === "No device", 3000, "No device");
  let since = 0; // ticks since the strip has shown a level again
  for (let i = 0; i < 60; i++) {
    if (i === 30) sim.plug();
    dial.rotate(1);
    if (deck.strip(dial).value !== "No device") since++;
    await sleep(50);
  }
  await deck.until(() => deck.strip(dial).value === `${sim.volume.RCA.toFixed(1)} dB`, 5000, "the level again");
  assert.ok(since > 5 && since < 30, `came back after ${60 - since} ticks`);
  const raised = sim.volume.RCA + 30;
  assert.ok(raised >= since - 1 && raised <= since + 2, `${since} ticks since it was back, raised by ${raised} dB`);
});

for (const keepRemainder of [true, false]) {
  check(`volume: a step is applied exactly once with old commands stuck in the amp (firmware that ${keepRemainder ? "keeps" : "drops"} them)`, async ({ sim, deck }) => {
    sim.keepRemainder = keepRemainder;
    await deck.launch();
    const dial = deck.show("volume");
    await ready(deck, dial);
    await released(deck, sim);
    sim.rx = [900, 901, 902, 903].map((n) => `{"Product":"${PRODUCT}","Action":"GetVolume","OutputMode":"Headphone","CommID":"sd-${n}"}\n`).join("");
    dial.rotate(6);
    await sleep(4000);
    assert.equal(sim.volume.RCA, -24);
    assert.equal(deck.strip(dial).value, "-24.0 dB");
  });
}

for (const [what, fault] of [["is lost", "dropReplies"], ["is cut short", "truncateReplies"]]) {
  check(`volume: a step is applied exactly once when its answer ${what}`, async ({ sim, deck }) => {
    await deck.launch();
    const dial = deck.show("volume");
    await ready(deck, dial);
    dial.rotate(-1); // warms the turn up, so that the next command is the step itself
    await deck.until(() => sim.volume.RCA === -31, 3000, "-31 dB");
    await sleep(400);
    sim[fault] = 1;
    dial.rotate(-6);
    await deck.until(() => deck.strip(dial).value === "-37.0 dB" && sim.volume.RCA === -37, 3000, "-37 dB");
    await sleep(4500);
    assert.equal(sim.volume.RCA, -37);
    assert.equal(deck.alerts(dial), 0);
  });
}

check("set volume: hits the output that is live now, and 45 means -45 dB", async ({ sim, deck }) => {
  sim.volume.Headphone = -10;
  await deck.launch();
  const key = deck.show("set-volume", { settings: { target: "45" } });
  await sleep(500);
  assert.equal(deck.title(key), "-45 dB");
  sim.pressKnob(); // headphones are live, the plugin has not seen it
  key.keyDown();
  await deck.until(() => sim.volume.Headphone === -45, 5000, "the headphones at -45 dB");
  assert.equal(sim.volume.RCA, -30);
  assert.ok(sim.peak.Headphone <= -10);
});

check("set volume: something that is no level is refused with a warning", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show("set-volume", { settings: { target: "loud" } });
  await sleep(400);
  assert.equal(deck.title(key), "Pick level");
  key.keyDown();
  await deck.until(() => deck.alerts(key) === 1, 2000, "the warning");
  assert.equal(sim.countOf("UpdateVolume"), 0);
});

// ---- Mute ------------------------------------------------------------------------

check("mute: pressing the dial mutes at once, spares the flash and gives the own offset back", async ({ sim, deck }) => {
  sim.settings.DSP.RCA["Output Offset"].Offset = -12;
  await deck.launch();
  const dial = deck.show("volume");
  const key = deck.show("mute", { column: 1 });
  await ready(deck, dial);
  await released(deck, sim);
  const from = deck.sent.length;
  const t = dial.press();
  const seen = await deck.waitFor((m) => m.event === "setFeedback" && m.payload.label, 2000, "the strip to change", from);
  assert.ok(seen.t - t < AT_ONCE, `shown after ${seen.t - t} ms`);
  const { label, value, bar, look } = deck.strip(dial);
  assert.deepEqual({ label, value, bar, look }, { label: "Speakers", value: "-30.0 dB", bar: 53, look: "muted" }, "red text and a grey bar; the words and the level stay");
  await deck.until(() => offset(sim, "RCA") === -127.5, 3000, "the amp to be muted");
  assert.equal(sim.volume.RCA, -30, "the volume setting stays");
  await deck.until(() => deck.keyState(key) === 1, 2000, "the Mute key to agree");
  assert.deepEqual(sim.log.filter((e) => e.cmd.Configuration).map((e) => e.cmd.Action), ["Audition"], "nothing written to flash");
  await sleep(500);
  dial.press();
  await deck.until(() => offset(sim, "RCA") === -12 && deck.strip(dial).look === "plain", 3000, "unmuted at the user's own offset");
  assert.deepEqual(words(key), [], "no words on the key, muted or not");
});

check("mute: the own offset survives a restart of the plugin while muted", async ({ sim, deck }) => {
  sim.settings.DSP.RCA["Output Offset"].Offset = -12;
  await deck.launch();
  let key = deck.show("mute");
  await deck.until(() => deck.keyState(key) === 0, 5000, "the state");
  key.keyDown();
  await deck.until(() => offset(sim, "RCA") === -127.5, 3000, "muted");
  await deck.kill();
  await deck.launch();
  key = deck.show("mute");
  await deck.until(() => deck.keyState(key) === 1, 5000, "the muted state");
  key.keyDown();
  await deck.until(() => offset(sim, "RCA") > -100, 4000, "unmuted");
  assert.equal(offset(sim, "RCA"), -12);
});

check("mute: a dial that is fixed to one output mutes that one", async ({ sim, deck }) => {
  await deck.launch(); // the speakers are live
  const dial = deck.show("volume", { settings: { mode: "Headphone" } });
  await ready(deck, dial, "-40.0 dB");
  dial.press();
  await deck.until(() => offset(sim, "Headphone") === -127.5, 4000, "the headphones to be muted");
  assert.equal(offset(sim, "RCA"), 0);
  assert.deepEqual([deck.strip(dial).label, deck.strip(dial).look], ["Headphones", "muted"]);
});

for (const gap of [40, 150]) {
  check(`mute: two presses ${gap} ms apart end where they started, without flicker`, async ({ sim, deck }) => {
    await deck.launch();
    const key = deck.show("mute");
    await deck.until(() => deck.keyState(key) === 0, 5000, "the state");
    await released(deck, sim); // opening the port leaves the second press plenty of time to get in between
    const from = deck.sent.length;
    key.keyDown();
    await sleep(gap);
    key.keyDown();
    await sleep(3000);
    assert.equal(offset(sim, "RCA"), 0);
    const states = deck.sent.slice(from).filter((m) => m.event === "setState").map((m) => m.payload.state);
    assert.deepEqual(states.filter((s, i) => s !== states[i - 1]), [1, 0], "muted, then unmuted, and nothing after that");
  });
}

// ---- Keys ------------------------------------------------------------------------

check("keys: the new state shows at once and is confirmed by the amp", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show("loudness");
  await deck.until(() => deck.keyState(key) === 0, 5000, "the state");
  await released(deck, sim);
  const from = deck.sent.length;
  const t = key.keyDown();
  const seen = await deck.waitFor((m) => m.event === "setState" && m.payload.state === 1, 2000, "on", from);
  assert.ok(seen.t - t < AT_ONCE, `shown after ${seen.t - t} ms`);
  await deck.until(() => sim.settings.DSP.RCA.Loudness.Enabled === "ON", 3000, "loudness on");
  await sleep(800);
  assert.equal(deck.keyState(key), 1);
  assert.equal(deck.alerts(key), 0);
});

check("keys: a change the amp never hears falls back to the old state, with one warning", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show("loudness");
  await deck.until(() => deck.keyState(key) === 0, 5000, "the state");
  await sleep(500);
  sim.silent = true;
  key.keyDown();
  await deck.until(() => deck.keyState(key) === 1, 1000, "the expected state");
  await deck.until(() => deck.alerts(key) === 1 && deck.keyState(key) === 0, 5000, "the warning and the old state");
});

check("keys: an out-of-date state is corrected before anything is written", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show("loudness");
  await deck.until(() => deck.keyState(key) === 0, 5000, "the state");
  await sleep(PAUSE);
  sim.settings.DSP.RCA.Loudness.Enabled = "ON"; // changed in Core
  key.keyDown();
  await deck.until(() => sim.settings.DSP.RCA.Loudness.Enabled === "OFF", 4000, "the real state to be toggled");
  await sleep(700);
  assert.equal(deck.keyState(key), 0);
});

check("keys: a page that comes back shows the last known state before the amp is asked", async ({ sim, deck }) => {
  sim.settings.DSP.RCA.Crossfeed.Enabled = "ON";
  await deck.launch();
  const key = deck.show("crossfeed");
  await deck.until(() => deck.keyState(key) === 1, 5000, "the state");
  key.hide();
  await released(deck, sim);
  const again = deck.show("crossfeed", { context: "crossfeed-again" });
  await deck.until(() => deck.keyState(again) === 1, 1000, "the state");
  assert.ok(again.last("setState").t - again.shownAt < AT_ONCE);
});

check("keys: Output, Input, Mute and LED carry no words; one left by an earlier version goes even while the amp is off", async ({ sim, deck }) => {
  sim.plugged = false;
  await deck.launch();
  const keys = ["output", "input", "mute", "led"].map((kind, column) => deck.show(kind, { column }));
  await deck.until(() => keys.every((key) => key.last("setTitle")?.payload.title === ""), 1500, "the labels to be blanked");
  sim.plug();
  await deck.until(() => keys.every((key) => deck.keyState(key) !== null), 11_000, "the states");
  assert.deepEqual(keys.flatMap(words), []);
});

check("keys: Output turns the headphones down before they can be heard", async ({ sim, deck }) => {
  sim.volume.Headphone = -12;
  await deck.launch();
  const key = deck.show("output");
  await deck.until(() => deck.keyState(key) === 1, 5000, "speakers live");
  key.keyDown();
  await deck.until(() => sim.output === "Headphone", 5000, "the headphones to be live");
  const at = sim.log.find((e) => e.cmd.Configuration?.General?.["Output Mode"] === "Headphone");
  assert.equal(at.volume.Headphone, -40, "already at -40 dB when the output was switched");
});

check("keys: Output stays where it is when the headphones cannot be turned down", async ({ sim, deck }) => {
  sim.volume.Headphone = -12;
  const handle = sim.handle.bind(sim);
  sim.handle = (cmd) => (cmd.Action === "UpdateVolume" ? { Status: true, Volume: sim.volume[cmd.OutputMode], CommID: cmd.CommID } : handle(cmd));
  await deck.launch();
  const key = deck.show("output");
  await deck.until(() => deck.keyState(key) === 1, 5000, "speakers live");
  key.keyDown();
  await deck.until(() => deck.alerts(key) === 1 && deck.keyState(key) === 1, 5000, "the warning, and the speakers still lit");
  assert.equal(sim.output, "RCA");
});

check("keys: LED off and on again keeps the user's LED mode", async ({ sim, deck }) => {
  sim.settings.UI["LED Mode"] = "5 MIN STANDBY";
  await deck.launch();
  const key = deck.show("led");
  await deck.until(() => deck.keyState(key) === 0, 5000, "lit");
  key.keyDown();
  await deck.until(() => sim.settings.UI["LED Mode"] === "OFF", 3000, "off");
  await sleep(600);
  key.keyDown();
  await deck.until(() => sim.settings.UI["LED Mode"] === "5 MIN STANDBY", 3000, "the same mode as before");
});

check("keys: DAC Filter goes round its three filters", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show("dac-filter");
  await deck.until(() => deck.title(key) === "Fast", 5000, "the state");
  for (const [value, title, state] of [["SLOW ROLLOFF", "Slow", 1], ["MIN PHASE", "Min phase", 2], ["FAST ROLLOFF", "Fast", 0]]) {
    key.keyDown();
    await deck.until(() => sim.settings.DAC["DAC Filter"] === value && deck.title(key) === title && deck.keyState(key) === state, 3000, value);
    await sleep(300);
  }
});

check("profiles: lit at once; loudness and the like are read again", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show("profile", { settings: { profileId: "1" } });
  const loud = deck.show("loudness", { column: 1 });
  await deck.until(() => deck.title(key) === "Aune\nAR9000" && deck.keyState(key) === 0, 5000, "the name");
  const handle = sim.handle.bind(sim);
  sim.handle = (cmd) => {
    if (cmd.Action === "ActivateProfile") sim.settings.DSP.RCA.Loudness.Enabled = "ON"; // the profile brings it along
    return handle(cmd);
  };
  const from = deck.sent.length;
  const t = key.keyDown();
  const seen = await deck.waitFor((m) => m.context === key.context && m.event === "setState" && m.payload.state === 1, 2000, "lit", from);
  assert.ok(seen.t - t < AT_ONCE);
  await deck.until(() => sim.profiles[1].Active && deck.keyState(loud) === 1, 4000, "the profile and its loudness");
});

check("profiles: while the amp is off, a key keeps the name of its profile", async ({ sim, deck }) => {
  await deck.launch();
  let key = deck.show("profile", { settings: { profileId: "2" } });
  await deck.until(() => deck.title(key) === "MR5 room", 5000, "the name");
  await sleep(200);
  await deck.kill();
  sim.plugged = false;
  await deck.launch();
  key = deck.show("profile", { settings: { profileId: "2" }, context: "profile-later" });
  await sleep(800);
  assert.equal(deck.title(key), "MR5 room");
  const other = deck.show("profile", { settings: {}, column: 2 });
  await sleep(200);
  assert.equal(deck.title(other), "Pick a\nprofile");
});

// ---- Multi Actions and modes -----------------------------------------------------

check("multi action: each step sets the state picked for it, in order, on the right output", async ({ sim, deck }) => {
  sim.volume.Headphone = -10;
  await deck.launch();
  const step = (kind, column, settings) => deck.show(kind, { isInMultiAction: true, column, settings });
  const output = step("output", 0), input = step("input", 1), loud = step("loudness", 2), level = step("set-volume", 3, { target: "-45" });
  await sleep(700);
  for (let round = 0; round < 2; round++) {
    // Fired one right after the other, like the app does; the second round finds it all done already.
    output.keyDown({ userDesiredState: 0 });
    input.keyDown({ userDesiredState: 1 });
    loud.keyDown({ userDesiredState: 1 });
    level.keyDown();
    await deck.until(() => sim.volume.Headphone === -45, 8000, "the headphones at -45 dB");
    await sleep(1500);
    assert.deepEqual([sim.output, sim.settings.General["Input Mode"], sim.settings.DSP.Headphone.Loudness.Enabled, sim.volume.RCA], ["Headphone", "SPDIF", "ON", -30], `round ${round + 1}`);
  }
  for (const key of [output, input, loud, level]) {
    assert.deepEqual(key.sent().filter((m) => ["setState", "setTitle", "setImage"].includes(m.event)), [], "the state picked in the app is not painted over");
  }
});

check("mode: optical + headphones + EQ at -45 dB, quiet before it is live, lit at once", async ({ sim, deck }) => {
  sim.volume.Headphone = -18;
  await deck.launch();
  const dial = deck.show("volume");
  const game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneOutput: "Headphone", sceneProfile: "1", sceneVolume: "-45" } });
  const pc = deck.show(MODE, { column: 2, settings: { sceneInput: "USB", sceneOutput: "RCA" } });
  await ready(deck, dial);
  await deck.until(() => deck.keyState(pc) === 1 && deck.keyState(game) === 0, 4000, "PC lit, Game dark");
  await released(deck, sim);
  const from = deck.sent.length;
  const t = game.keyDown();
  const lit = await deck.waitFor((m) => m.context === game.context && m.event === "setState" && m.payload.state === 1, 2000, "Game lit", from);
  assert.ok(lit.t - t < AT_ONCE);
  await deck.until(() => sim.output === "Headphone", 6000, "the headphones to be live");
  assert.equal(sim.log.find((e) => e.cmd.Configuration?.General?.["Output Mode"]).volume.Headphone, -45, "at -45 dB before it could be heard");
  await sleep(1500);
  assert.deepEqual([sim.settings.General["Input Mode"], sim.profiles[1].Active, sim.volume], ["SPDIF", true, { Headphone: -45, RCA: -30 }]);
  assert.deepEqual([deck.keyState(game), deck.keyState(pc), deck.strip(dial).label, deck.strip(dial).value], [1, 0, "Headphones", "-45.0 dB"]);
  // Turning the dial afterwards does not put the key out: the level is the dial's business.
  dial.rotate(3);
  await deck.until(() => sim.volume.Headphone === -42, 3000, "-42 dB");
  assert.equal(deck.keyState(game), 1);
  sim.settings.General["Input Mode"] = "USB"; // changed on the amp
  dial.tap();
  await deck.until(() => deck.keyState(game) === 0, 3000, "Game dark");
});

check("mode: without a level, headphones come on at -40 dB or lower", async ({ sim, deck }) => {
  sim.volume.Headphone = -5;
  await deck.launch();
  const key = deck.show(MODE, { settings: { sceneOutput: "Headphone" } });
  await sleep(700);
  key.keyDown();
  await deck.until(() => sim.output === "Headphone", 5000, "the headphones to be live");
  assert.equal(sim.log.find((e) => e.cmd.Configuration?.General?.["Output Mode"]).volume.Headphone, -40);
});

check("mode: turning up comes last", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show(MODE, { settings: { sceneInput: "SPDIF", sceneVolume: "-20" } });
  await sleep(700);
  key.keyDown();
  await deck.until(() => sim.volume.RCA === -20, 5000, "-20 dB");
  const input = sim.log.findIndex((e) => e.cmd.Configuration?.General?.["Input Mode"] === "SPDIF");
  const up = sim.log.findIndex((e) => e.cmd.Action === "UpdateVolume");
  assert.ok(input !== -1 && input < up);
  assert.equal(sim.output, "RCA");
});

check("mode: a deleted EQ profile stops it before anything is switched", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show(MODE, { settings: { sceneInput: "SPDIF", sceneOutput: "Headphone", sceneProfile: "77", sceneVolume: "-45" } });
  await sleep(700);
  key.keyDown();
  await deck.until(() => deck.alerts(key) === 1, 5000, "the warning");
  assert.deepEqual([sim.output, sim.settings.General["Input Mode"], deck.keyState(key)], ["RCA", "USB", 0]);
});

check("mode: loudness, crossfeed and the LED are set as well, on the output it switches to and before it gets louder", async ({ sim, deck }) => {
  const panel = await readFile(path.join(PLUGIN, "ui/key.html"), "utf8");
  for (const setting of ["loudness", "crossfeed", "led"]) {
    const offered = [...panel.match(new RegExp(`setting="${setting}"[\\s\\S]*?</sdpi-select>`))[0].matchAll(/<option value="(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(offered, ["keep", "ON", "OFF"], `${setting} in the panel`);
  }
  sim.volume.Headphone = -60;
  await deck.launch(); // the speakers are live
  const dial = deck.show("volume");
  const night = deck.show(MODE, { column: 1, settings: { symbol: "night", sceneOutput: "Headphone", sceneVolume: "-50", loudness: "ON", crossfeed: "ON", led: "OFF" } });
  const [loudness, crossfeed, led] = ["loudness", "crossfeed", "led"].map((kind, i) => deck.show(kind, { column: i, row: 1 }));
  await ready(deck, dial);
  await deck.until(() => deck.keyState(night) === 0 && deck.keyState(led) === 0, 3000, "the states");
  await released(deck, sim);
  const from = deck.sent.length;
  const t = night.keyDown();
  const lit = await deck.waitFor((m) => m.context === night.context && m.event === "setState" && m.payload.state === 1, 2000, "Night lit", from);
  assert.ok(lit.t - t < AT_ONCE, `lit after ${lit.t - t} ms`);
  await deck.until(() => sim.volume.Headphone === -50, 6000, "-50 dB");
  await sleep(800);
  const { Headphone: phones, RCA: speakers } = sim.settings.DSP;
  assert.deepEqual([sim.output, phones.Loudness.Enabled, phones.Crossfeed.Enabled, sim.settings.UI["LED Mode"]], ["Headphone", "ON", "ON", "OFF"]);
  assert.deepEqual([speakers.Loudness.Enabled, speakers.Crossfeed.Enabled], ["OFF", "OFF"], "the speakers' own settings are left alone");
  const first = (find) => sim.log.findIndex(find);
  const order = [first((e) => e.cmd.Configuration?.General?.["Output Mode"] === "Headphone"), first((e) => e.cmd.Configuration?.DSP?.Headphone?.Loudness), first((e) => e.cmd.Action === "UpdateVolume" && e.cmd.Delta > 0)];
  assert.ok(order[0] !== -1 && order[0] < order[1] && order[1] < order[2], `the switch, loudness, turning up: commands ${order.join(", ")}`);
  assert.deepEqual([night, loudness, crossfeed, led].map((key) => deck.keyState(key)), [1, 1, 1, 1], "the mode is lit, and the keys for what it set show it");
  loudness.keyDown(); // the amp is no longer set that way
  await deck.until(() => deck.keyState(night) === 0, 3000, "Night dark");
  assert.equal(deck.alerts(night), 0);
});

check("mode: LED on brings back the user's own LED mode, and a mode may be nothing but that", async ({ sim, deck }) => {
  sim.settings.UI["LED Mode"] = "5 MIN STANDBY";
  await deck.launch();
  const off = deck.show(MODE, { settings: { led: "OFF" } });
  const on = deck.show(MODE, { column: 1, settings: { led: "ON" } });
  await deck.until(() => deck.keyState(on) === 1 && deck.keyState(off) === 0, 5000, "lit for what is so");
  off.keyDown();
  await deck.until(() => sim.settings.UI["LED Mode"] === "OFF" && deck.keyState(off) === 1 && deck.keyState(on) === 0, 4000, "off");
  on.keyDown();
  await deck.until(() => sim.settings.UI["LED Mode"] === "5 MIN STANDBY" && deck.keyState(on) === 1 && deck.keyState(off) === 0, 4000, "the own LED mode back");
  on.keyDown(); // already so: nothing to write
  await sleep(1200);
  assert.equal(sim.log.filter((e) => e.cmd.Configuration?.UI).length, 2);
  assert.equal(deck.alerts(on) + deck.alerts(off), 0);
});

check("mode: what its EQ profile brings along is kept, and the mode's own choice comes after it", async ({ sim, deck }) => {
  // A firmware that wants whole groups written: a stale reading would put the profile's reference level back.
  await writeFile(path.join(deck.pluginDir, "capabilities.json"), JSON.stringify({ schema: 2, firmware: sim.firmware, testedAt: "before", steps: [{ name: "before", ok: true }], caps: { partialUpdates: false, valueForm: "bare", audition: true } }));
  sim.profileBrings[1] = { Loudness: { Enabled: "OFF", ReferenceLevel: -30 }, Crossfeed: { Enabled: "ON" } };
  sim.settings.DSP.Headphone.Loudness.Enabled = "ON";
  await deck.launch();
  const key = deck.show(MODE, { settings: { sceneOutput: "Headphone", sceneProfile: "1", loudness: "ON" } });
  await sleep(700);
  key.keyDown();
  await deck.until(() => sim.output === "Headphone" && sim.profiles[1].Active && deck.keyState(key) === 1, 6000, "the headphones with their EQ");
  await sleep(800);
  assert.deepEqual(sim.settings.DSP.Headphone.Loudness, { Enabled: "ON", ReferenceLevel: -30 });
  assert.equal(sim.settings.DSP.Headphone.Crossfeed.Enabled, "ON", "left as the profile set it");
  assert.equal(deck.keyState(key), 1);
});

check("mode: a setting this firmware does not have stops it before anything is switched", async ({ sim, deck }) => {
  delete sim.settings.DSP.Headphone.Crossfeed;
  await deck.launch();
  const key = deck.show(MODE, { settings: { sceneInput: "SPDIF", sceneOutput: "Headphone", crossfeed: "ON" } });
  await sleep(700);
  key.keyDown();
  await deck.until(() => deck.alerts(key) === 1, 5000, "the warning");
  await sleep(500);
  assert.deepEqual([sim.output, sim.settings.General["Input Mode"], deck.keyState(key)], ["RCA", "USB", 0]);
  assert.equal(sim.log.filter((e) => e.cmd.Configuration).length, 0, "nothing written");
});

check("mode: one that is not set up warns and changes nothing", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show(MODE);
  await sleep(500);
  key.keyDown();
  await deck.until(() => deck.alerts(key) === 1, 2000, "the warning");
  assert.equal(sim.log.filter((e) => e.cmd.Configuration).length, 0);
});

check("mode: the symbol fills the key; with a title it is smaller, with one of two lines smaller still", async ({ sim, deck }) => {
  sim.plugged = false; // how the key looks has nothing to do with the amp
  const looks = async (key, size, title) => {
    const want = [await picture(`mode/${size.replace("*", "inactive")}@2x.png`), await picture(`mode/${size.replace("*", "active")}@2x.png`)];
    await deck.until(() => image(key, 0) === want[0] && image(key, 1) === want[1] && key.last("setTitle")?.payload.title === title, 2000, `${size} with the title ${JSON.stringify(title)}`);
  };
  await deck.launch();
  const key = deck.show(MODE, { settings: { symbol: "game" } });
  await looks(key, "game/*", "");
  assert.ok(key.last("setImage").t - key.shownAt < 150, `the symbol came after ${key.last("setImage").t - key.shownAt} ms`);
  key.setSettings({ symbol: "game", title: "Game" });
  await looks(key, "game/*-titled", "Game\n"); // the empty line lifts it off the tile's lower rim, like every other label
  key.setSettings({ symbol: "night", title: "Game Mode" }); // ten letters fit on a line
  await looks(key, "night/*-titled", "Game Mode\n");
  key.setSettings({ symbol: "night", title: " Movie night " });
  await looks(key, "night/*-titled2", "Movie\nnight\n");
  key.setSettings({ symbol: "pc", title: "Zoom and Teams calls" }); // a third line has no room of its own
  await looks(key, "pc/*-titled2", "Zoom and\nTeams\ncalls\n");
  key.setSettings({ symbol: "night", title: "  " });
  await looks(key, "night/*", "");
  key.setSettings({ symbol: "no such thing" });
  await looks(key, "tiles/*", "");
  await looks(deck.show(MODE, { column: 1 }), "tiles/*", "");
  assert.equal(deck.alerts(key), 0);
});

check("mode: every symbol offered in the panel can be shown, on every background", async ({ deck }) => {
  const panel = await readFile(path.join(PLUGIN, "ui/key.html"), "utf8");
  const offered = [...panel.match(/setting="symbol"[\s\S]*?<\/sdpi-select>/)[0].matchAll(/<option value="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(offered, ["tiles", "game", "music", "pc", "movies", "night"]);
  await deck.launch();
  const seen = new Set();
  for (const [i, symbol] of offered.entries()) {
    for (const title of ["", "Title", "Movie night"]) {
      for (const background of ["tile", "black"]) {
        const key = deck.show(MODE, { settings: { symbol, title, background }, context: `${symbol}-${title}-${background}`, column: i % 4 });
        await deck.until(() => image(key, 0) && image(key, 1), 2000, `${symbol}, ${title || "no title"}, ${background}`);
        seen.add(image(key, 0)).add(image(key, 1));
        assert.equal(deck.alerts(key), 0);
      }
    }
  }
  assert.equal(seen.size, offered.length * 3 * 2 * 2, "no two of them look the same");
});

check("mode: without the user's own picture the key falls back to its symbol, not to an empty tile", async ({ deck }) => {
  await deck.launch();
  const key = deck.show(MODE, { settings: { symbol: "pc", background: "own", img1: path.join(deck.root, "gone.png") } });
  await deck.until(() => image(key, 0) && image(key, 1), 2000, "both images");
  assert.equal(image(key, 0), await picture("mode/pc/inactive@2x.png"), "none chosen for this state");
  assert.equal(image(key, 1), await picture("mode/pc/active@2x.png"), "chosen, but the file is gone");
  assert.equal(deck.alerts(key), 1);
});

// ---- Modes Page key ----------------------------------------------------------------

check("page: Modes opens the Modes page that comes with the plugin, and Back goes back", async ({ deck }) => {
  const { MODES_PROFILE } = await import(pathToFileURL(path.join(PLUGIN, "bin/modes-page.js")));
  const manifest = JSON.parse(await readFile(path.join(PLUGIN, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.Profiles.map((p) => p.Name), [MODES_PROFILE], "it asks for the profile the plugin brings");
  await stat(path.join(PLUGIN, `${MODES_PROFILE}.streamDeckProfile`));
  await deck.launch();
  const switched = (from) => deck.waitFor((m) => m.event === "switchToProfile", 2000, "a change of profile", from);

  const modes = deck.show("page");
  await deck.until(() => deck.title(modes) === "Modes" && image(modes, undefined), 2000, "the Modes key");
  assert.equal(image(modes, undefined), await picture("page/modes-titled@2x.png"));
  await deck.until(() => modes.last("setSettings")?.payload.title === "Modes", 2000, "its title kept as a setting");
  let from = deck.sent.length;
  modes.keyDown();
  let m = await switched(from);
  assert.deepEqual([m.device, m.payload], ["rig-streamdeck-plus", { profile: MODES_PROFILE }]);

  const back = deck.show("page", { settings: { to: "back", title: "Back" }, column: 1 });
  await deck.until(() => deck.title(back) === "Back" && image(back, undefined), 2000, "the Back key");
  assert.equal(image(back, undefined), await picture("page/back-titled@2x.png"));
  from = deck.sent.length;
  back.keyDown();
  m = await switched(from);
  assert.deepEqual([m.device, m.payload], ["rig-streamdeck-plus", {}], "no profile named: the one before");
  assert.equal(back.last("setSettings"), undefined, "a key that has its title is left as it is");
  assert.equal(deck.alerts(modes) + deck.alerts(back), 0);
});

check("page: the title follows what the key does, and every Look is drawn", async ({ deck }) => {
  await deck.launch();
  // Turned into Back, a key still called Modes is called Back, on the key and in the panel.
  const turned = deck.show("page", { settings: { to: "back", title: "Modes" } });
  await deck.until(() => deck.title(turned) === "Back", 2000, "the title Back");
  await deck.until(() => turned.last("setSettings")?.payload.title === "Back", 2000, "the setting Back");
  const own = path.join(PLUGIN, "imgs/actions/mode/pc/active@2x.png"); // any picture of the user's
  const seen = new Set();
  for (const [i, to] of ["modes", "back"].entries()) {
    for (const title of ["", "Title", "Movie night"]) {
      for (const background of ["tile", "black", "color", "own"]) {
        if (background === "own" && title) continue; // the user's picture does not change with the title
        const settings = { to, title, background, bgColor: "#2050a0", img0: own };
        const key = deck.show("page", { settings, context: `${to}-${title}-${background}`, column: 1 + i });
        await deck.until(() => image(key, undefined), 2000, `${to}, ${title || "no title"}, ${background}`);
        seen.add(image(key, undefined));
        assert.equal(deck.title(key), title.replace(" ", "\n"), "the user's title, as it is");
        assert.equal(key.last("setSettings"), undefined, "nothing to correct");
        assert.equal(deck.alerts(key), 0);
      }
    }
  }
  assert.equal(seen.size, 2 * 3 * 3 + 1, "no two of them look the same, the user's own picture being one and the same");
});

check("dial: press, tap and long touch do what the panel says, and the app is told", async ({ sim, deck }) => {
  sim.volume.Headphone = -20;
  await deck.launch();
  const dial = deck.show("volume", { settings: { press: "refresh", tap: "output", hold: "none", hpCap: "-50" } });
  await ready(deck, dial);
  assert.deepEqual(dial.last("setTriggerDescription").payload, { rotate: "Volume up / down", push: "Re-read from the amp", touch: "Switch output" });
  const from = sim.log.length;
  dial.tap(true);
  await sleep(700);
  assert.equal(sim.log.length, from, "long touch: nothing");
  dial.press();
  await sleep(900);
  assert.deepEqual([...new Set(actions(sim, from))].sort(), ["Describe", "GetVolume"], "press: only reads");
  dial.tap();
  await deck.until(() => deck.strip(dial).label === "Headphones", AT_ONCE * 3, "the label at once");
  await deck.until(() => sim.output === "Headphone", 5000, "the output to switch");
  assert.equal(sim.volume.Headphone, -50, "with the start level from this dial's own panel");
  dial.setSettings({});
  await sleep(200);
  assert.deepEqual(dial.last("setTriggerDescription").payload, { rotate: "Volume up / down", push: "Mute / unmute", touch: "Re-read from the amp", longTouch: "Re-read from the amp" });
});

// ---- Connection ------------------------------------------------------------------

for (const readFails of [true, false]) {
  check(`connection: the amp vanishing in mid-turn, twice, neither ends nor jams the plugin (${readFails ? "driver reports it" : "handle goes stale"})`, async ({ sim, deck }) => {
    deck.globalSettings = { holdPort: true };
    await deck.launch();
    const dial = deck.show("volume");
    await ready(deck, dial);
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 4; i++) {
        dial.rotate(-1);
        await sleep(40);
      }
      sim.unplug({ readFails });
      dial.rotate(-1);
      await deck.until(() => deck.strip(dial).value === "No device", 5000, "No device on the strip");
      sim.plug();
      await deck.until(() => deck.strip(dial).value === `${sim.volume.RCA.toFixed(1)} dB`, 12_000, "the level to come back by itself");
      const before = sim.volume.RCA;
      dial.rotate(-2);
      await deck.until(() => sim.volume.RCA === before - 2, 4000, "the dial to work again");
    }
    assert.ok(deck.alive);
    assert.doesNotMatch(await deck.logText(), /uncaught|unhandled/i);
  });
}

check("connection: switched on after the computer, the deck fills in by itself", async ({ sim, deck }) => {
  sim.plugged = false;
  await deck.launch();
  const dial = deck.show("volume");
  const key = deck.show("output", { column: 1 });
  await deck.until(() => deck.strip(dial).value === "No device", 5000, "No device on the strip");
  await sleep(6000);
  assert.equal(deck.alerts(dial) + deck.alerts(key), 0, "no warnings with nobody touching the deck");
  sim.plug();
  await deck.until(() => deck.strip(dial).value === "-30.0 dB" && deck.keyState(key) === 1, 11_000, "the strip and the key");
  await deck.until(() => sim.openHandles === 0, 1500, "the port to be given back right away");
});

for (const [what, use] of [
  ["a setting key", ({ crossfeed }) => crossfeed.keyDown()],
  ["an EQ key", ({ eq }) => eq.keyDown()],
  ["the dial", ({ dial }) => dial.rotate(-1)],
]) {
  check(`connection: using ${what} also brings everything else on the deck up to date`, async ({ sim, deck }) => {
    await deck.launch(); // the speakers are live
    const dial = deck.show("volume");
    const [output, input, loudness, crossfeed, filter, led] = ["output", "input", "loudness", "crossfeed", "dac-filter", "led"].map((kind, column) => deck.show(kind, { column }));
    const eq = deck.show("profile", { settings: { profileId: "3" }, context: "speaker-eq" }); // one for the speakers; what changes is the headphones'
    const other = deck.show("profile", { settings: { profileId: "1" }, context: "headphone-eq" });
    await ready(deck, dial);
    await deck.until(() => deck.keyState(other) === 0, 3000, "the EQ keys");
    await sleep(PAUSE);
    // Somebody uses the amp itself:
    sim.pressKnob();
    sim.volume.Headphone = -52;
    Object.assign(sim.settings.General, { "Input Mode": "SPDIF" });
    sim.settings.DSP.Headphone.Loudness.Enabled = "ON";
    sim.settings.DAC["DAC Filter"] = "MIN PHASE";
    sim.settings.UI["LED Mode"] = "OFF";
    for (const p of sim.profiles) if (p.Type === "Headphone") p.Active = p.ID === 1;
    use({ dial, crossfeed, eq });
    const shown = () => [...[output, input, loudness, filter, led, other].map((key) => deck.keyState(key)), deck.strip(dial).label, deck.strip(dial).value].join(" ");
    const want = `0 1 1 2 1 1 Headphones ${what === "the dial" ? "-53.0" : "-52.0"} dB`;
    await deck.until(() => shown() === want, 4000, want).catch((err) => assert.fail(`${err.message}; the deck shows ${shown()}`));
  });
}

check("connection: with Core on the port the strip says so, and recovers when Core is closed", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  await ready(deck, dial);
  await released(deck, sim);
  sim.busy = true;
  dial.rotate(-1);
  await deck.until(() => deck.strip(dial).value === "Port busy" && deck.alerts(dial) === 1, 3000, "Port busy");
  for (let i = 0; i < 8; i++) {
    dial.rotate(-1);
    await sleep(40);
  }
  assert.equal(deck.alerts(dial), 1, "one warning for the turn, not one per tick");
  sim.busy = false;
  await deck.until(() => deck.strip(dial).value === "-30.0 dB", 12_000, "the level again");
  await deck.until(() => sim.openHandles === 0, 1500, "the port to be given back right away");
});

check("connection: after sleep the dead handle is replaced and everything is read again", async ({ sim, deck }) => {
  deck.globalSettings = { holdPort: true };
  await deck.launch();
  const dial = deck.show("volume");
  await ready(deck, dial);
  const opens = sim.opens;
  sim.unplug({ readFails: false }); // the handle survives sleep, but nothing comes through it any more
  sim.plug();
  sim.turnKnobTo(-22);
  deck.wakeUp();
  await deck.until(() => deck.strip(dial).value === "-22.0 dB", 8000, "the new level");
  assert.equal(sim.opens, opens + 1);
  assert.equal(deck.alerts(dial), 0);
});

check("connection: a hung amp does not make a burst of presses wait one after the other", async ({ sim, deck }) => {
  await deck.launch();
  const keys = ["input", "loudness", "crossfeed", "led", "dac-filter"].map((kind, column) => deck.show(kind, { column }));
  await deck.until(() => keys.every((k) => k.last("setState")), 5000, "the states");
  await sleep(PAUSE);
  sim.silent = true;
  const t = Date.now();
  for (const k of keys) k.keyDown();
  await deck.until(() => keys.every((k) => deck.alerts(k) === 1), 12_000, "five warnings");
  assert.ok(Date.now() - t < 6000, `took ${Date.now() - t} ms`);
});

check("connection: the sync follows the amp, asks at a fixed pace and does not pile up", async ({ sim, deck }) => {
  deck.globalSettings = { pollSeconds: "2" };
  await deck.launch();
  const dial = deck.show("volume");
  const profile = deck.show("profile", { column: 1, settings: { profileId: "3" } });
  await ready(deck, dial);
  sim.turnKnobTo(-26);
  sim.handle({ Product: PRODUCT, Action: "ActivateProfile", ProfileID: 3 });
  await deck.until(() => deck.strip(dial).value === "-26.0 dB" && deck.keyState(profile) === 1, 6000, "the changes made on the amp");
  sim.silent = true;
  await sleep(12_000);
  sim.silent = false;
  const from = sim.log.length;
  dial.rotate(-1);
  await deck.until(() => sim.volume.RCA === -27, 6000, "the dial to work");
  assert.ok(sim.log.length - from < 8, `${sim.log.length - from} commands came first`);
  assert.equal(deck.alerts(profile), 0);
});

check("connection: the chosen port is respected from the first command on", async ({ sim, deck }) => {
  deck.globalSettings = { port: "COM9" };
  await deck.launch();
  const dial = deck.show("volume");
  await deck.until(() => deck.strip(dial).value === "No device", 5000, "No device on the strip");
  assert.equal(sim.opens, 0, "the auto-detected port was not touched");
  deck.changeGlobalSettings({ port: "auto" });
  await ready(deck, dial);
});

check("connection: first contact tests how settings are written and leaves no trace; new firmware is tested again", { fresh: true }, async ({ sim, deck }) => {
  const before = JSON.stringify(sim.settings);
  await deck.launch();
  const dial = deck.show("volume");
  const caps = () => deck.globalSettings.state?.capabilities;
  await deck.until(() => caps()?.firmware === "2.4.0", 8000, "the self-test's result");
  assert.equal(JSON.stringify(sim.settings), before);
  assert.equal(caps().caps.audition, true);
  await deck.until(async () => JSON.stringify((await json(deck, "state.json"))?.capabilities) === JSON.stringify(caps()), 2000, "the same in the plugin's own file");
  await ready(deck, dial);
  const tests = () => sim.log.filter((e) => e.cmd.Configuration?.UI).length;
  const once = tests();
  dial.tap();
  await sleep(1500);
  assert.equal(tests(), once, "not again with the same firmware");
  sim.firmware = "2.5.0";
  dial.tap();
  await deck.until(() => caps()?.firmware === "2.5.0", 8000, "the second test");
  await sleep(500);
  assert.equal(JSON.stringify(sim.settings), before);
});

// ---- What the plugin remembers ----------------------------------------------------

/** How often the self-test has run: it is the only one to write the screen's contrast. */
const selfTests = (sim) => sim.log.filter((e) => e.cmd.Action === "Update" && e.cmd.Configuration?.UI?.["Screen Contrast"] !== undefined).length;

check("memory: an update of the plugin keeps the offset under a mute, the LED mode and what the self-test found", { fresh: true }, async ({ sim, deck }) => {
  sim.settings.DSP.RCA["Output Offset"].Offset = -6;
  sim.settings.UI["LED Mode"] = "5 MIN STANDBY";
  await deck.launch();
  let mute = deck.show("mute");
  let led = deck.show("led", { column: 1 });
  await deck.until(() => deck.globalSettings.state?.capabilities?.firmware === "2.4.0", 8000, "the self-test's result in the app's settings");
  await deck.until(() => deck.keyState(mute) === 0 && deck.keyState(led) === 0, 3000, "the states");
  mute.keyDown();
  led.keyDown();
  await deck.until(() => offset(sim, "RCA") === -127.5 && sim.settings.UI["LED Mode"] === "OFF", 4000, "muted, and the LED off");
  await deck.until(() => deck.globalSettings.state?.offsetBeforeMute?.RCA === -6 && deck.globalSettings.state?.ledOnMode === "5 MIN STANDBY", 2000, "both in the app's settings");
  assert.equal(selfTests(sim), 1);
  const kept = structuredClone(deck.globalSettings.state);
  await deck.reinstall();
  assert.equal(await json(deck, "state.json"), null, "the plugin's own folder is new");
  await deck.launch();
  mute = deck.show("mute", { context: "mute-updated" });
  led = deck.show("led", { column: 1, context: "led-updated" });
  await deck.until(() => deck.keyState(mute) === 1 && deck.keyState(led) === 1, 5000, "muted and LED off, as it was left");
  await sleep(1500); // a self-test would have begun by now
  mute.keyDown();
  led.keyDown();
  await deck.until(() => offset(sim, "RCA") === -6 && sim.settings.UI["LED Mode"] === "5 MIN STANDBY", 4000, "the own offset and the own LED mode").catch((err) => assert.fail(`${err.message}; offset ${offset(sim, "RCA")}, LED ${sim.settings.UI["LED Mode"]}`));
  assert.equal(selfTests(sim), 1, "no second self-test");
  assert.deepEqual(await json(deck, "state.json"), kept, "and the new folder has its copy again");
});

check("memory: a write that Windows refuses for a moment is tried again, and one that is refused all along stops nothing and loses nothing", async ({ sim, deck }) => {
  sim.settings.DSP.RCA["Output Offset"].Offset = -6;
  sim.settings.UI["LED Mode"] = "5 MIN STANDBY";
  const complaints = async () => ((await deck.logText()).match(/state\.json: EPERM/g) ?? []).length;

  // Refused twice, as when a virus scanner is looking at the file. The third try goes through.
  await deck.launch({ env: { RIG_REFUSE_STATE_WRITES: "2" } });
  const dial = deck.show("volume");
  const mute = deck.show("mute", { column: 1 });
  await ready(deck, dial);
  mute.keyDown();
  await deck.until(() => offset(sim, "RCA") === -127.5 && deck.keyState(mute) === 1, 4000, "muted");
  await deck.until(() => deck.globalSettings.state?.offsetBeforeMute?.RCA === -6, 2000, "the offset in the app's settings");
  await sleep(500); // the write is over by now; the file is looked at once, not while it is being replaced
  assert.equal((await json(deck, "state.json"))?.offsetBeforeMute?.RCA, -6, "and in the plugin's own file");
  assert.equal(await complaints(), 0, "nothing to report");
  await deck.kill();

  // Refused every time, as if the file were locked for good. The key still does its work, a
  // third of a second later, and what was to be written is in the app's settings.
  await deck.launch({ env: { RIG_REFUSE_STATE_WRITES: "100000" } });
  const led = deck.show("led", { column: 2, context: "led-locked" });
  await deck.until(() => deck.keyState(led) === 0, 6000, "the LED key showing on");
  await sleep(600);
  led.keyDown();
  await deck.until(() => sim.settings.UI["LED Mode"] === "OFF" && deck.keyState(led) === 1, 5000, "the LED off");
  await deck.until(() => deck.globalSettings.state?.ledOnMode === "5 MIN STANDBY", 2000, "the LED mode to come back to in the app's settings");
  await deck.until(async () => (await complaints()) > 0, 3000, "the plugin saying in its log that the file could not be written");
  assert.equal(deck.alerts(led), 0, "that is no reason to warn on the key");
  await sleep(500);
  assert.equal((await json(deck, "state.json"))?.ledOnMode, undefined, "it is not in the file");
  await deck.kill();

  // The next start, with nobody in the way. The newer copy is the app's, and the LED comes back the way the user had it.
  await deck.launch();
  const again = deck.show("led", { column: 2, context: "led-free" });
  await deck.until(() => deck.keyState(again) === 1, 6000, "the LED key showing off");
  await sleep(600);
  again.keyDown();
  await deck.until(() => sim.settings.UI["LED Mode"] === "5 MIN STANDBY", 5000, "the user's own LED mode").catch((err) => assert.fail(`${err.message}; it is ${sim.settings.UI["LED Mode"]}`));
  await sleep(500);
  assert.equal((await json(deck, "state.json"))?.ledOnMode, "5 MIN STANDBY", "and the file has caught up");
});

check("memory: a settings panel that writes back an older copy does not undo it", async ({ sim, deck }) => {
  sim.settings.DSP.RCA["Output Offset"].Offset = -9;
  await deck.launch();
  const dial = deck.show("volume");
  const mute = deck.show("mute", { column: 1 });
  await ready(deck, dial);
  await deck.until(() => deck.globalSettings.state?.capabilities, 2000, "the plugin's entry in the app's settings");
  const panel = structuredClone(deck.globalSettings); // an open panel holds on to what it was given
  mute.keyDown();
  await deck.until(() => deck.globalSettings.state?.offsetBeforeMute?.RCA === -9, 3000, "the offset in the app's settings");
  deck.changeGlobalSettings({ ...panel, pollSeconds: "5" }); // the user changes Sync display in that panel
  await deck.until(() => deck.globalSettings.state?.offsetBeforeMute?.RCA === -9 && deck.globalSettings.pollSeconds === "5", 2000, "the plugin's entry back, with the user's change");
  await deck.until(() => sim.openHandles === 1, 3000, "the port held open for the sync");
});

check("memory: an app that sends the plugin's own entries back does not set it off again", async ({ sim, deck }) => {
  deck.echoGlobalSettings = true;
  deck.globalSettings = { pollSeconds: "2" };
  await deck.launch();
  const dial = deck.show("volume");
  const mute = deck.show("mute", { column: 1 });
  await ready(deck, dial);
  for (let i = 0; i < 3; i++) {
    mute.keyDown();
    await sleep(900);
  }
  const writes = () => deck.sent.filter((m) => m.event === "setGlobalSettings").length;
  const settled = writes();
  await sleep(1500);
  assert.equal(writes(), settled, "no back and forth");
  assert.ok(settled <= 4, `${settled} writes for one mute and the self-test's result`);
  assert.equal((await deck.logText()).split("Element IV settings:").length - 1, 1, "the connection is set up once");
  assert.deepEqual(deck.globalSettings.state?.offsetBeforeMute, { RCA: 0 }, "and the entry is there");
  assert.equal(deck.globalSettings.pollSeconds, "2");
});

// ---- The rest --------------------------------------------------------------------

check("log: quiet while all is well, and a failure brings the messages before it along", async ({ sim, deck }) => {
  deck.globalSettings = { pollSeconds: "2" };
  await deck.launch();
  const dial = deck.show("volume");
  await ready(deck, dial);
  const file = path.join(deck.pluginDir, "logs", "com.awot.element-iv.0.log");
  const size = (await stat(file)).size;
  await sleep(7000);
  assert.equal((await stat(file)).size, size, "nothing written by three rounds of sync");
  sim.silent = true;
  dial.rotate(-1);
  await deck.until(() => deck.alerts(dial) === 1, 9000, "the warning");
  assert.match(await deck.logText(), /messages to and from the device:[\s\S]*GetVolume[\s\S]*UpdateVolume|messages to and from the device:[\s\S]*Describe/);
  sim.silent = false;
  deck.changeGlobalSettings({ verboseLog: true });
  await deck.until(() => deck.strip(dial).value === "-30.0 dB", 12_000, "the amp again");
  dial.tap();
  await sleep(900);
  assert.match(await deck.logText(), /DEBUG Element IV → /);
});

check("send json: a setting changed that way shows on its key, also right after a reading", async ({ sim, deck }) => {
  await deck.launch();
  const key = deck.show("loudness");
  const json = deck.show("send-json", { column: 1, settings: { json: '{"Action":"Update","Configuration":{"DSP":{"RCA":{"Loudness":{"Enabled":"ON"}}}}}' } });
  await deck.until(() => deck.keyState(key) === 0, 5000, "the state");
  json.keyDown();
  await deck.until(() => deck.keyState(key) === 1, 3000, "loudness on");
  assert.equal(sim.settings.DSP.RCA.Loudness.Enabled, "ON");
});

check("send json: answers land in last-response.json; nonsense is refused and harmless", async ({ sim, deck }) => {
  await deck.launch();
  const read = async () => (await json(deck, "last-response.json")) ?? {};
  const key = deck.show("send-json", { settings: { json: "" } });
  key.keyDown();
  await deck.until(async () => (await read()).response?.Firmware === "2.4.0", 4000, "the Describe reply");
  for (const json of ["null", "5", "[1]", "{oops"]) {
    key.setSettings({ json });
    key.keyDown();
    await sleep(150);
    assert.match((await read()).error ?? "", /Invalid JSON/, json);
  }
  assert.equal(deck.alerts(key), 4);
  key.setSettings({ json: '{"Action":"Nope"}' });
  key.keyDown();
  await deck.until(() => deck.alerts(key) === 5, 3000, "the warning");
  assert.equal((await read()).response.Reason, "Invalid action requested");
  // A change made this way shows on the other keys.
  const loud = deck.show("loudness", { column: 1 });
  await deck.until(() => deck.keyState(loud) === 0, 4000, "the state");
  key.setSettings({ json: '{"Action":"Update","Configuration":{"DSP":{"RCA":{"Loudness":{"Enabled":"ON"}}}}}' });
  key.keyDown();
  await deck.until(() => deck.keyState(loud) === 1, 4000, "loudness on");
  assert.ok(sim.log.every((e) => e.cmd.Product === PRODUCT));
});

check("panels: ports and profiles for the dropdowns, errors in words", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  const key = deck.show(MODE, { column: 1 });
  await ready(deck, dial);
  const ports = await deck.askPanel(dial, "volume", "getPorts");
  assert.deepEqual(ports.items.map((i) => i.value), ["auto", "COM3", "COM7"]);
  assert.match(ports.items[2].label, /✓ Element IV/);
  const profiles = await deck.askPanel(key, "profile", "getProfiles");
  assert.deepEqual(profiles.items[0], { label: "DCA E3 Harman (headphones) • active", value: "0" });
  const mode = await deck.askPanel(key, MODE, "getModeProfiles");
  assert.deepEqual(mode.items.map((i) => i.value), ["keep", "0", "1", "2", "3"]);
  await released(deck, sim);
  sim.busy = true;
  const busy = await deck.askPanel(key, "profile", "getProfiles");
  assert.match(busy.items[0].label, /busy.*Close JDS Labs Core/);
});

check("looks: a background changed in the Stream Deck app shows up by itself, once", async ({ deck }) => {
  const { blank, encodePng } = await import(pathToFileURL(path.join(PLUGIN, "bin/raster.js")));
  const prof = path.join(deck.root, "ProfilesV3", "ABC.sdProfile");
  const page = path.join(prof, "Profiles", "P1");
  await mkdir(path.join(page, "Images"), { recursive: true });
  await writeFile(path.join(page, "Images", "a.png"), encodePng(blank(800, 100, [200, 0, 0, 255])));
  await writeFile(path.join(page, "Images", "b.png"), encodePng(blank(800, 100, [0, 0, 200, 255])));
  await writeFile(path.join(page, "Images", "k.png"), encodePng(blank(400, 200, [0, 90, 0, 255])));
  await writeFile(path.join(prof, "manifest.json"), JSON.stringify({ Device: { UUID: "rig-streamdeck-plus" }, Pages: { Current: "p1" } }));
  const setPage = (strip) =>
    writeFile(
      path.join(page, "manifest.json"),
      JSON.stringify({
        Controllers: [
          { Type: "Encoder", Background: `Images/${strip}`, Actions: { "0,0": { Actions: [{ UUID: "com.awot.element-iv.volume", Settings: {} }] } } },
          { Type: "Keypad", Background: "Images/k.png", Actions: { "1,0": { UUID: "com.awot.element-iv.mute", Settings: { background: "app" } } } },
        ],
      }),
    );
  await setPage("a.png");
  await deck.launch();
  const dial = deck.show("volume");
  const key = deck.show("mute", { column: 1, settings: { background: "app" } });
  await ready(deck, dial);
  await sleep(1000);
  const backgrounds = () => dial.sent().filter((m) => m.payload?.bg).length;
  const images = () => key.sent().filter((m) => m.event === "setImage").length;
  assert.deepEqual([backgrounds(), images()], [1, 2]);
  await sleep(5000);
  assert.deepEqual([backgrounds(), images()], [1, 2], "nothing sent while nothing changes");
  await setPage("b.png");
  await deck.until(() => backgrounds() === 2, 8000, "the new background");
});

check("looks: the last choice wins, also when the one before it took longer to draw", async ({ deck }) => {
  await deck.launch();
  const key = deck.show(MODE, { settings: { symbol: "game" } });
  const dial = deck.show("volume", { settings: { background: "black" } });
  const strip = () => deck.strip(dial).raw.bg;
  await deck.until(() => image(key, 1) && strip(), 2000, "the first images");
  const black = strip();
  for (let i = 0; i < 5; i++) {
    // The app's files have to be looked through for the first choice; the second one is in memory or quickly drawn.
    key.setSettings({ symbol: "game", background: "app" });
    key.setSettings({ symbol: "game" });
    dial.setSettings({ background: "app" });
    dial.setSettings({ background: "black" });
    await sleep(150);
    assert.equal(image(key, 1), await picture("mode/game/active@2x.png"), `the key, round ${i + 1}`);
    assert.equal(strip(), black, `the strip, round ${i + 1}`);
  }
});

check("looks: off its tile, a symbol that is the same drawing in both states shows the state by colour", async ({ sim, deck }) => {
  sim.plugged = false; // how a key looks has nothing to do with the amp
  const { PNG } = await import(pathToFileURL(path.join(PLUGIN, "node_modules/pngjs/lib/png.js")));
  /** Green and blue of everything on the key, as a share of its red: [1, 1] is white or grey. */
  const cast = (dataUrl) => {
    const { data } = PNG.sync.read(Buffer.from(dataUrl.split(",")[1], "base64"));
    const sum = [0, 0, 0];
    for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
    return [sum[1] / sum[0], sum[2] / sum[0]];
  };
  const white = ([g, b]) => g > 0.85 && b > 0.85;
  const red = ([g, b]) => g < 0.3 && b < 0.35; // #ff3b47, what the strip turns while muted
  const amber = ([g, b]) => g > 0.55 && g < 0.75 && b < 0.25; // #ffa62b, the lit tiles
  await deck.launch();
  const shows = async (key, [off, on], what) => {
    await deck.until(() => image(key, 0)?.startsWith("data:image/png") && image(key, 1)?.startsWith("data:image/png"), 3000, `${what}: a picture for each state`);
    const got = [cast(image(key, 0)), cast(image(key, 1))];
    assert.ok(off(got[0]) && on(got[1]), `${what}: ${got.map((c) => c.map((v) => v.toFixed(2)).join("/")).join(" and ")}`);
  };
  const keys = [];
  const show = (kind, settings) => keys[keys.push(deck.show(kind, { settings, column: keys.length % 4, context: `key-${keys.length}` })) - 1];
  for (const background of ["black", "app"]) {
    await shows(show("mute", { background }), [white, red], `Mute, ${background}`);
    for (const [symbol, title] of [["game", ""], ["night", "Night"], ["movies", "Movie night"]]) {
      await shows(show(MODE, { symbol, title, background }), [white, amber], `Mode ${symbol}, ${background}`);
    }
    await shows(show("profile", { profileId: "1", background }), [white, amber], `EQ Profile, ${background}`);
    await shows(show("loudness", { background }), [white, amber], `Loudness, ${background}`);
    await shows(show("crossfeed", { background }), [white, amber], `Crossfeed, ${background}`);
  }
  await shows(show("output", { background: "black" }), [white, white], "Output, which says it with its picture");
  for (const key of keys) assert.equal(deck.alerts(key), 0);
});

check("looks: a picture that is gone is reported once, not every few seconds", async ({ deck }) => {
  await deck.launch();
  const dial = deck.show("volume", { settings: { background: "image", bgImage: path.join(deck.root, "nope.png") } });
  const key = deck.show("mute", { column: 1, settings: { background: "own", img0: path.join(deck.root, "a.png"), img1: path.join(deck.root, "b.png") } });
  await ready(deck, dial);
  await sleep(9000);
  assert.deepEqual([deck.alerts(dial), deck.alerts(key)], [1, 2], "one for the strip, one for each of the key's two pictures");
  key.setSettings({ background: "black" });
  await deck.until(() => key.sent().filter((m) => m.event === "setImage" && m.payload.image?.startsWith("data:image/png")).length === 2, 2000, "two images");
});

// ---- Mode: a second press goes back ---------------------------------------------------

/** Everything about the simulated amp that a mode could have changed, in one piece of text. */
const whole = (sim) => JSON.stringify({ settings: sim.settings, volume: sim.volume, active: sim.profiles.filter((p) => p.Active).map((p) => p.ID) });
/** What was done to the amp since command number `from`, without the questions. */
const changes = (sim, from) => sim.log.slice(from).filter((e) => ["UpdateVolume", "ActivateProfile", "Update", "Audition"].includes(e.cmd.Action));
/**
 * What there is to go back to, as the plugin has it on record. Asked of its entry in the app's
 * settings, not of its own file: that file is replaced in one go, and on Windows a test that
 * is reading it at that moment is in the way of that.
 */
const home = (deck) => deck.globalSettings.state?.home;

check("mode back: a second press goes back to how the amp was set, in the safe order, and the key goes dark at once", async ({ sim, deck }) => {
  // The user's own setup: headphones on USB at -25 dB, with their second profile.
  sim.settings.General["Output Mode"] = "Headphone";
  sim.volume.Headphone = -25;
  [sim.profiles[0].Active, sim.profiles[1].Active] = [false, true];
  await deck.launch();
  const dial = deck.show("volume");
  const game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneOutput: "RCA", sceneProfile: "3", loudness: "ON" } });
  const input = deck.show("input", { column: 2 });
  await ready(deck, dial, "-25.0 dB");
  // Turned up a little on the amp itself since the deck last asked: what counts is how the amp is set, not what the deck shows.
  await sleep(PAUSE);
  sim.turnKnobTo(-22);
  const custom = whole(sim);
  game.keyDown();
  await deck.until(() => sim.output === "RCA" && sim.settings.General["Input Mode"] === "SPDIF" && sim.profiles[3].Active && deck.keyState(game) === 1, 6000, "Game set and lit");
  await deck.until(() => home(deck)?.output === "Headphone", 3000, "the setup from before on record");
  assert.deepEqual(home(deck), {
    output: "Headphone", input: "USB",
    outputs: { Headphone: { level: -22 }, RCA: { profileId: "2", loudness: false } },
    via: { sceneInput: "SPDIF", sceneOutput: "RCA", sceneProfile: "3", loudness: "ON" },
  });
  assert.equal(sim.volume.Headphone, -22, "the headphones were left as they were");
  await released(deck, sim);
  assert.deepEqual((await json(deck, "state.json"))?.home, home(deck), "and it is in the plugin's own file too");

  const [from, sentFrom] = [sim.log.length, deck.sent.length];
  const t = game.keyDown();
  const dark = await deck.waitFor((m) => m.context === game.context && m.event === "setState" && m.payload.state === 0, 2000, "Game dark", sentFrom);
  assert.ok(dark.t - t < AT_ONCE, `dark after ${dark.t - t} ms`);
  const usb = await deck.waitFor((m) => m.context === input.context && m.event === "setState" && m.payload.state === 0, 2000, "the Input key showing USB", sentFrom);
  assert.ok(usb.t - t < AT_ONCE, "and the other keys show where it is going");
  await deck.until(() => sim.output === "Headphone" && sim.volume.Headphone === -22, 8000, "the headphones back at -22 dB");
  await sleep(1200);
  const did = changes(sim, from);
  // Quieter first, the EQ, what is the speakers' own while they are still live, input, output, and louder last.
  assert.deepEqual(did.map((e) => e.cmd.Action), ["UpdateVolume", "UpdateVolume", "ActivateProfile", "Update", "Update", "Update", "UpdateVolume", "UpdateVolume"]);
  assert.equal(did[3].cmd.Configuration.DSP.RCA.Loudness.Enabled, "OFF");
  assert.equal(did[4].cmd.Configuration.General["Input Mode"], "USB");
  assert.equal(did[5].cmd.Configuration.General["Output Mode"], "Headphone");
  assert.equal(did[5].volume.Headphone, -40, "when they went live: no louder than headphones may come on");
  assert.equal(sim.peak.Headphone, -22, "and then up to where they were, never above it");
  assert.equal(whole(sim), custom, "as if the mode had never been pressed");
  assert.equal(home(deck), null, "nothing left to go back to");
  assert.deepEqual([deck.keyState(game), deck.alerts(game)], [0, 0]);

  // The next press sets the mode again, and the one after that goes back again.
  game.keyDown();
  await deck.until(() => sim.output === "RCA" && deck.keyState(game) === 1, 6000, "Game again");
  await deck.until(() => home(deck)?.output === "Headphone", 3000, "on record again");
  game.keyDown();
  await deck.until(() => whole(sim) === custom, 8000, "back again");
});

check("mode back: from one mode to the next it stays the setup from before any of them", async ({ sim, deck }) => {
  sim.settings.UI["LED Mode"] = "5 MIN STANDBY";
  await deck.launch();
  const dial = deck.show("volume");
  const game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneOutput: "RCA" } });
  const movies = deck.show(MODE, { column: 2, settings: { sceneInput: "SPDIF", sceneOutput: "RCA", loudness: "ON", led: "OFF" } });
  const music = deck.show(MODE, { column: 3, settings: { sceneInput: "USB", sceneOutput: "Headphone", sceneProfile: "1" } });
  await ready(deck, dial);
  const custom = whole(sim);
  game.keyDown();
  await deck.until(() => sim.settings.General["Input Mode"] === "SPDIF" && deck.keyState(game) === 1, 5000, "Game");
  await sleep(600);
  movies.keyDown();
  await deck.until(() => sim.settings.DSP.RCA.Loudness.Enabled === "ON" && sim.settings.UI["LED Mode"] === "OFF" && deck.keyState(movies) === 1, 5000, "Movies");
  await sleep(600);
  music.keyDown();
  await deck.until(() => sim.output === "Headphone" && sim.profiles[1].Active && sim.settings.General["Input Mode"] === "USB", 6000, "Music");
  await deck.until(() => deck.keyState(music) === 1 && deck.keyState(game) === 0 && deck.keyState(movies) === 0, 3000, "only Music lit");
  await deck.until(() => home(deck)?.via?.sceneProfile === "1", 3000, "Music on record as the last one");
  assert.notEqual(whole(sim), custom);

  music.keyDown(); // again: not back to Movies, and not to Game
  await deck.until(() => whole(sim) === custom, 8000, "the setup from before all three").catch((err) => assert.fail(`${err.message}\n${whole(sim)}\n${custom}`));
  assert.equal(sim.settings.UI["LED Mode"], "5 MIN STANDBY", "the LED in its own way of being on");
  await deck.until(() => [game, movies, music].every((key) => deck.keyState(key) === 0), 3000, "all three dark");
  assert.equal(deck.alerts(game) + deck.alerts(movies) + deck.alerts(music), 0);
});

check("mode back: a mode the amp was already set like has nothing to go back to, and is what the next one goes back to", async ({ sim, deck }) => {
  sim.settings.General["Input Mode"] = "SPDIF"; // Game's setup, made by hand or by another program
  await deck.launch();
  const dial = deck.show("volume");
  const game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneOutput: "RCA" } });
  const movies = deck.show(MODE, { column: 2, settings: { sceneInput: "SPDIF", sceneOutput: "RCA", loudness: "ON" } });
  await ready(deck, dial);
  await deck.until(() => deck.keyState(game) === 1 && deck.keyState(movies) === 0, 3000, "Game lit");
  const gameSetup = whole(sim);
  const from = sim.log.length;
  game.keyDown();
  await sleep(1500);
  assert.deepEqual(changes(sim, from), [], "nothing to set, nothing to go back to");
  assert.deepEqual([deck.keyState(game), deck.alerts(game), home(deck) ?? null], [1, 0, null]);

  movies.keyDown();
  await deck.until(() => sim.settings.DSP.RCA.Loudness.Enabled === "ON" && deck.keyState(movies) === 1, 5000, "Movies");
  await deck.until(() => home(deck)?.outputs?.RCA?.loudness === false, 3000, "on record");
  movies.keyDown();
  await deck.until(() => whole(sim) === gameSetup, 6000, "Game's setup");
  await deck.until(() => deck.keyState(game) === 1 && deck.keyState(movies) === 0, 3000, "Game lit, Movies dark");
});

check("mode back: something set by hand ends the row, and the next mode remembers the setup it is pressed from", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  const game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", crossfeed: "ON" } });
  const movies = deck.show(MODE, { column: 2, settings: { sceneInput: "SPDIF", loudness: "ON" } });
  const input = deck.show("input", { column: 3 });
  await ready(deck, dial);
  game.keyDown();
  await deck.until(() => sim.settings.General["Input Mode"] === "SPDIF" && sim.settings.DSP.RCA.Crossfeed.Enabled === "ON" && deck.keyState(game) === 1, 5000, "Game");
  await sleep(600);
  input.keyDown(); // by hand: Game is no longer in use, and this is a setup of the user's own
  await deck.until(() => sim.settings.General["Input Mode"] === "USB" && deck.keyState(game) === 0, 4000, "USB by hand");
  await sleep(600);
  const own = whole(sim);
  movies.keyDown();
  await deck.until(() => sim.settings.DSP.RCA.Loudness.Enabled === "ON" && deck.keyState(movies) === 1, 5000, "Movies");
  await deck.until(() => home(deck)?.via?.loudness === "ON", 3000, "on record");
  assert.equal(home(deck).outputs.RCA.crossfeed, undefined, "what Game had found is no longer in it");
  movies.keyDown();
  await deck.until(() => whole(sim) === own, 6000, "the setup made by hand");
  assert.equal(sim.settings.DSP.RCA.Crossfeed.Enabled, "ON");
});

check("mode back: what is remembered survives a restart and an update of the plugin", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  let game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneOutput: "Headphone" } });
  await ready(deck, dial);
  const custom = whole(sim);
  game.keyDown();
  await deck.until(() => sim.output === "Headphone" && sim.settings.General["Input Mode"] === "SPDIF" && deck.keyState(game) === 1, 6000, "Game");
  await deck.until(() => deck.globalSettings.state?.home?.output === "RCA", 3000, "the setup from before in the app's settings too");
  await deck.reinstall(); // the plugin's folder is new; the app has kept its settings for the plugin
  assert.equal(await json(deck, "state.json"), null);
  await deck.launch();
  game = deck.show(MODE, { column: 1, context: "game-updated", settings: { title: "Renamed since", symbol: "game", sceneInput: "SPDIF", sceneOutput: "Headphone" } });
  await deck.until(() => deck.keyState(game) === 1, 6000, "Game lit after the update");
  await sleep(800);
  game.keyDown();
  await deck.until(() => whole(sim) === custom, 8000, "the setup from before the update");
});

check("mode back: a mode that is only a level is lit at that level, and a second press goes back to the level before", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  const quiet = deck.show(MODE, { column: 1, settings: { sceneVolume: "-52" } });
  await ready(deck, dial);
  assert.equal(deck.keyState(quiet), 0);
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -52 && deck.keyState(quiet) === 1, 6000, "-52 dB and lit");
  await sleep(600);
  const from = sim.log.length;
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -30 && deck.keyState(quiet) === 0, 6000, "-30 dB again, and dark");
  assert.deepEqual(changes(sim, from).map((e) => e.cmd.Delta), [10, 10, 2], "up in steps");

  // Turned by hand it is no longer in use: the next press sets it, from a setup of the user's own.
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -52 && deck.keyState(quiet) === 1, 6000, "-52 dB");
  await sleep(600);
  dial.rotate(4);
  await deck.until(() => sim.volume.RCA === -48 && deck.keyState(quiet) === 0, 4000, "-48 dB by hand, and dark");
  await sleep(1300);
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -52 && deck.keyState(quiet) === 1, 6000, "-52 dB again");
  await sleep(600);
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -48, 6000, "back to the -48 dB set by hand");

  // The same when it was the amp's own knob, which the deck has not heard of: the amp is asked before the press is decided.
  await sleep(800);
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -52 && deck.keyState(quiet) === 1, 6000, "-52 dB once more");
  await sleep(PAUSE);
  sim.turnKnobTo(-45);
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -52, 6000, "-52 dB: it was not at its level any more, so the press set it");
  await sleep(800);
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -45, 6000, "back to the -45 dB of the knob");
});

check("mode back: the output that is being listened to is not turned up to a level from modes ago", async ({ sim, deck }) => {
  sim.settings.General["Output Mode"] = "Headphone";
  sim.volume.Headphone = -25; // the user's own setup
  await deck.launch();
  const dial = deck.show("volume");
  const game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneOutput: "RCA" } });
  const music = deck.show(MODE, { column: 2, settings: { sceneOutput: "Headphone", crossfeed: "ON" } });
  await ready(deck, dial, "-25.0 dB");
  game.keyDown();
  await deck.until(() => sim.output === "RCA" && deck.keyState(game) === 1, 6000, "Game");
  await sleep(600);
  music.keyDown();
  await deck.until(() => sim.output === "Headphone" && sim.settings.DSP.Headphone.Crossfeed.Enabled === "ON" && deck.keyState(music) === 1, 6000, "Music");
  assert.equal(sim.volume.Headphone, -40, "they came on quietly");
  await sleep(800);
  dial.rotate(5); // and were turned to taste
  await deck.until(() => sim.volume.Headphone === -35, 4000, "-35 dB by the dial");
  await sleep(1300);
  const from = sim.log.length;
  music.keyDown(); // back: the headphones stay live
  await deck.until(() => sim.settings.General["Input Mode"] === "USB" && sim.settings.DSP.Headphone.Crossfeed.Enabled === "OFF" && deck.keyState(music) === 0, 6000, "the setup from before");
  await sleep(1200);
  assert.equal(sim.volume.Headphone, -35, "not the -25 of before the modes: that is ten decibels up, in the ears, on one press");
  assert.deepEqual(changes(sim, from).filter((e) => e.cmd.Action === "UpdateVolume"), []);
  assert.equal(home(deck), null);
});

check("mode back: an output that comes back is turned up to where it is set now, and never above where it was before the modes", async ({ sim, deck }) => {
  sim.settings.General["Output Mode"] = "Headphone";
  sim.volume.Headphone = -25;
  await deck.launch();
  const dial = deck.show("volume");
  const game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneOutput: "RCA" } });
  const music = deck.show(MODE, { column: 2, settings: { sceneOutput: "Headphone", crossfeed: "ON" } });
  await ready(deck, dial, "-25.0 dB");
  const press = async (key, output) => {
    key.keyDown();
    await deck.until(() => sim.output === output && deck.keyState(key) === 1, 6000, `${output} live and the key lit`);
    await sleep(800);
  };
  const whenLive = (from) => changes(sim, from).find((e) => e.cmd.Configuration?.General?.["Output Mode"] === "Headphone").volume.Headphone;
  const raised = (from) => changes(sim, from).filter((e) => e.cmd.Action === "UpdateVolume" && e.cmd.Delta > 0).map((e) => e.volume.Headphone);

  // Quieter now than before the modes: other headphones, say, since the morning.
  await press(game, "RCA");
  await press(music, "Headphone");
  dial.rotate(5);
  await deck.until(() => sim.volume.Headphone === -35, 4000, "-35 dB by the dial");
  await sleep(1300);
  await press(game, "RCA");
  let from = sim.log.length;
  game.keyDown(); // back to the headphones
  await deck.until(() => sim.output === "Headphone" && sim.volume.Headphone === -35 && deck.keyState(game) === 0, 8000, "the headphones at -35 dB");
  await sleep(1200);
  assert.equal(whenLive(from), -40, "when they went live");
  assert.deepEqual(raised(from), [-35], "up again to where they were set, not to the -25 of the morning");
  assert.equal(sim.settings.General["Input Mode"], "USB");

  // Louder now than before the modes (here by the amp's own knob): it comes back no louder than it was then.
  await press(game, "RCA"); // remembered from here: the headphones at -35
  await press(music, "Headphone");
  sim.turnKnobTo(-20);
  await sleep(PAUSE);
  await press(game, "RCA");
  from = sim.log.length;
  game.keyDown();
  await deck.until(() => sim.output === "Headphone" && sim.volume.Headphone === -35 && deck.keyState(game) === 0, 8000, "the headphones at -35 dB again");
  await sleep(1200);
  assert.equal(whenLive(from), -40);
  assert.deepEqual(raised(from), [-35]);

  // Before the modes it was quieter than an output may come on at: then that is where it comes on.
  sim.turnKnobTo(-45);
  await sleep(PAUSE);
  await press(game, "RCA"); // remembered from here: the headphones at -45
  await press(music, "Headphone");
  sim.turnKnobTo(-37);
  await sleep(PAUSE);
  await press(game, "RCA");
  from = sim.log.length;
  game.keyDown();
  await deck.until(() => sim.output === "Headphone" && sim.volume.Headphone === -45 && deck.keyState(game) === 0, 8000, "the headphones at -45 dB");
  await sleep(1200);
  assert.equal(whenLive(from), -45);
  assert.deepEqual(raised(from), []);
});

check("mode back: a level of the last mode is taken back, and one of a mode before it is not", async ({ sim, deck }) => {
  await deck.launch(); // the speakers at -30
  const dial = deck.show("volume");
  const loud = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneVolume: "-20" } });
  const quiet = deck.show(MODE, { column: 2, settings: { sceneInput: "SPDIF", sceneVolume: "-50" } });
  const desk = deck.show(MODE, { column: 3, settings: { sceneInput: "SPDIF", led: "OFF" } });
  await ready(deck, dial);
  loud.keyDown();
  await deck.until(() => sim.volume.RCA === -20 && deck.keyState(loud) === 1, 6000, "Loud");
  await deck.until(() => deck.keyState(quiet) === 1, 2000, "Quiet lit along with it: the level does not count for that");
  await sleep(800);
  quiet.keyDown(); // lit, but with its level still to set: this sets it, and does not go back
  await deck.until(() => sim.volume.RCA === -50, 6000, "-50 dB");
  await deck.until(() => home(deck)?.own?.level === -20, 3000, "on record: Quiet put its level in place of -20 dB");
  assert.equal(sim.settings.General["Input Mode"], "SPDIF");
  let from = sim.log.length;
  quiet.keyDown(); // back: Quiet's level is taken back, as far as the level from before the modes
  await deck.until(() => sim.volume.RCA === -30 && sim.settings.General["Input Mode"] === "USB" && deck.keyState(quiet) === 0, 8000, "-30 dB and USB");
  await sleep(1000);
  assert.ok(changes(sim, from).every((e) => e.volume.RCA <= -30), "not to the -20 dB that Loud had made of it");

  // A mode set after Quiet has no level of its own to take back, so the level stays as it is heard.
  quiet.keyDown();
  await deck.until(() => sim.volume.RCA === -50 && deck.keyState(quiet) === 1, 6000, "-50 dB again");
  await sleep(800);
  desk.keyDown();
  await deck.until(() => sim.settings.UI["LED Mode"] === "OFF" && deck.keyState(desk) === 1, 6000, "Desk");
  await deck.until(() => home(deck)?.led === true && home(deck).own === undefined, 3000, "on record, without a level of Desk's own");
  from = sim.log.length;
  desk.keyDown();
  await deck.until(() => sim.settings.UI["LED Mode"] === "ON" && sim.settings.General["Input Mode"] === "USB" && deck.keyState(desk) === 0, 6000, "the LED on and USB");
  await sleep(1000);
  assert.equal(sim.volume.RCA, -50);
  assert.deepEqual(changes(sim, from).filter((e) => e.cmd.Action === "UpdateVolume"), []);
});

check("mode back: nothing is turned up above the dial's ceiling", async ({ sim, deck }) => {
  sim.settings.General["Output Mode"] = "Headphone";
  sim.volume.Headphone = -4; // by the amp's own knob, above the ceiling the dial has been given
  await deck.launch();
  const dial = deck.show("volume", { settings: { maxVolume: "-10" } });
  const quiet = deck.show(MODE, { column: 1, settings: { sceneVolume: "-50" } });
  const game = deck.show(MODE, { column: 2, settings: { sceneOutput: "RCA" } });
  await ready(deck, dial, "-4.0 dB");
  const raised = (from) => changes(sim, from).filter((e) => e.cmd.Action === "UpdateVolume" && e.cmd.Delta > 0).map((e) => e.volume.Headphone);

  // A level of the mode's own, taken back.
  quiet.keyDown();
  await deck.until(() => sim.volume.Headphone === -50 && deck.keyState(quiet) === 1, 6000, "-50 dB");
  await sleep(800);
  let from = sim.log.length;
  quiet.keyDown();
  await deck.until(() => sim.volume.Headphone === -10 && deck.keyState(quiet) === 0, 8000, "-10 dB").catch((err) => assert.fail(`${err.message}; at ${sim.volume.Headphone} dB`));
  await sleep(1000);
  assert.ok(raised(from).every((level) => level <= -10), `up by way of ${raised(from).join(", ")}`);

  // An output that comes back.
  sim.turnKnobTo(-4);
  await sleep(PAUSE);
  game.keyDown();
  await deck.until(() => sim.output === "RCA" && deck.keyState(game) === 1, 6000, "the speakers");
  await sleep(800);
  from = sim.log.length;
  game.keyDown();
  await deck.until(() => sim.output === "Headphone" && sim.volume.Headphone === -10 && deck.keyState(game) === 0, 8000, "the headphones at -10 dB").catch((err) => assert.fail(`${err.message}; at ${sim.volume.Headphone} dB`));
  await sleep(1000);
  assert.ok(raised(from).every((level) => level <= -10), `up by way of ${raised(from).join(", ")}`);
});

check("mode back: on the way back the output that is not live is only ever turned down", async ({ sim, deck }) => {
  await deck.launch(); // speakers at -30, headphones at -40
  const dial = deck.show("volume");
  const night = deck.show(MODE, { column: 1, settings: { sceneOutput: "Headphone", sceneVolume: "-45", led: "OFF" } });
  await ready(deck, dial);
  night.keyDown();
  await deck.until(() => sim.output === "Headphone" && sim.volume.Headphone === -45 && deck.keyState(night) === 1, 6000, "Night");
  await sleep(800);
  dial.rotate(3);
  await deck.until(() => sim.volume.Headphone === -42, 4000, "-42 dB by the dial");
  await sleep(1300);
  assert.equal(deck.keyState(night), 1, "the level is the dial's business");
  night.keyDown();
  await deck.until(() => sim.output === "RCA" && sim.settings.UI["LED Mode"] === "ON" && deck.keyState(night) === 0, 6000, "the speakers again");
  await sleep(1200);
  assert.deepEqual(sim.volume, { Headphone: -42, RCA: -30 }, "the headphones are quieter than they were before the mode, and not live: left alone");
});

check("mode back: a profile that is gone stops the way back before anything is switched, and nothing is forgotten", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  const desk = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneProfile: "3" } });
  await ready(deck, dial);
  desk.keyDown();
  await deck.until(() => sim.profiles[3].Active && sim.settings.General["Input Mode"] === "SPDIF" && deck.keyState(desk) === 1, 6000, "Desk");
  await deck.until(() => home(deck)?.outputs?.RCA?.profileId === "2", 3000, "on record");
  sim.profiles.splice(2, 1); // deleted in JDS Labs' app while the mode was on
  const from = sim.log.length;
  desk.keyDown();
  await deck.until(() => deck.alerts(desk) === 1, 6000, "the warning");
  await sleep(600);
  assert.deepEqual(changes(sim, from).filter((e) => e.cmd.Action !== "ActivateProfile"), [], "nothing was switched");
  assert.equal(sim.settings.General["Input Mode"], "SPDIF");
  assert.equal(home(deck)?.outputs?.RCA?.profileId, "2", "still on record");
});

check("mode back: a step of a Multi Action sets its mode every time, and the key on the deck still leads back", async ({ sim, deck }) => {
  await deck.launch();
  const dial = deck.show("volume");
  const settings = { sceneInput: "SPDIF", sceneOutput: "Headphone", loudness: "ON" };
  const step = deck.show(MODE, { isInMultiAction: true, column: 1, settings });
  const key = deck.show(MODE, { column: 2, settings });
  await ready(deck, dial);
  const custom = whole(sim);
  step.keyDown({ userDesiredState: 0 });
  await deck.until(() => sim.output === "Headphone" && sim.settings.DSP.Headphone.Loudness.Enabled === "ON" && deck.keyState(key) === 1, 6000, "the mode");
  await deck.until(() => home(deck)?.output === "RCA", 3000, "on record");
  await sleep(600);
  const set = whole(sim);
  for (const state of [0, 1]) {
    const from = sim.log.length;
    step.keyDown({ userDesiredState: state }); // the same Multi Action again: the mode is set already, and stays
    await sleep(1500);
    assert.deepEqual(changes(sim, from), [], "nothing to do");
    assert.equal(whole(sim), set);
  }
  assert.equal(home(deck)?.output, "RCA", "and what there is to go back to is kept");
  assert.deepEqual(step.sent().filter((m) => ["setState", "setTitle", "setImage"].includes(m.event)), [], "the state picked in the app is not painted over");
  key.keyDown(); // the key itself
  await deck.until(() => whole(sim) === custom, 8000, "the setup from before");
});

check("mode back: firmware that takes a group at a time gets input and output both set, and both put back", async ({ sim, deck }) => {
  await writeFile(path.join(deck.pluginDir, "capabilities.json"), JSON.stringify({ schema: 2, firmware: sim.firmware, testedAt: "before", steps: [{ name: "before", ok: true }], caps: { partialUpdates: false, valueForm: "bare", audition: true } }));
  await deck.launch();
  const dial = deck.show("volume");
  const game = deck.show(MODE, { column: 1, settings: { sceneInput: "SPDIF", sceneOutput: "Headphone" } });
  await ready(deck, dial);
  const custom = whole(sim);
  game.keyDown();
  await deck.until(() => sim.output === "Headphone" && deck.keyState(game) === 1, 6000, "the headphones");
  await sleep(1200);
  assert.equal(sim.settings.General["Input Mode"], "SPDIF", "the write of the output did not take the input back");
  game.keyDown();
  await deck.until(() => sim.output === "RCA", 6000, "the speakers again");
  await sleep(1200);
  assert.equal(whole(sim), custom);
});

// ---- Runner ----------------------------------------------------------------------

async function runOne({ name, run, options }) {
  const sim = new SimElement();
  const deck = new MockStreamDeck(PLUGIN, await sim.listen());
  await deck.start();
  // Except for a "fresh" install, the self-test has been done already.
  if (!options.fresh) {
    const done = { schema: 2, firmware: sim.firmware, testedAt: "before", steps: [{ name: "before", ok: true }], caps: { partialUpdates: true, valueForm: "bare", audition: true } };
    await writeFile(path.join(deck.pluginDir, "capabilities.json"), JSON.stringify(done));
  }
  try {
    await run({ sim, deck });
    assert.ok(deck.alive, `the plugin process ended: ${JSON.stringify(deck.exit)} ${deck.stderr.slice(-400)}`);
    return { name, ok: true };
  } catch (err) {
    const log = (await deck.logText()).trim().split("\n").slice(-12).map((l) => `      ${l.slice(0, 240)}`).join("\n");
    return { name, ok: false, why: `${err.stack}\n    log:\n${log}` };
  } finally {
    await deck.stop();
    await sim.stop();
  }
}

const filter = process.argv[2]?.toLowerCase();
const todo = checks.filter(({ name }) => !filter || name.toLowerCase().includes(filter));
let next = 0;
let failed = 0;
const started = Date.now();
await Promise.all(
  Array.from({ length: Number(process.env.JOBS ?? 5) }, async () => {
    while (next < todo.length) {
      const r = await runOne(todo[next++]);
      if (!r.ok) failed++;
      console.log(r.ok ? `ok    ${r.name}` : `FAIL  ${r.name}\n    ${r.why}`);
    }
  }),
);
console.log(`\n${failed ? `${failed} of ` : "all "}${todo.length} checks ${failed ? "failed" : "passed"} in ${Math.round((Date.now() - started) / 1000)} s`);
process.exit(failed ? 1 : 0);
