// Stream Deck plugin for the JDS Labs Element IV.
//
// Actions:
//   volume      (dial)  rotate = volume up/down; press, tap and long touch are configurable (press = mute)
//   output      (key)   headphones ↔ speakers (RCA)
//   input       (key)   USB ↔ optical (S/PDIF)
//   mute        (key)   mute / unmute the active output (Output Offset, not saved to flash)
//   loudness    (key)   loudness on/off for the active output
//   crossfeed   (key)   crossfeed on/off for the active output
//   dac-filter  (key)   cycles the DAC reconstruction filter
//   led         (key)   front LED on/off
//   profile     (key)   activate an EQ profile stored on the device
//   mode        (key)   input + output + EQ profile + volume in one press
//   set-volume  (key)   jump to an absolute volume in safe ≤10 dB steps
//   send-json   (key)   send any JSON command from the protocol doc
//
// How it fits together: device.js speaks the amp's protocol, amp.js keeps what is known about
// the amp and queues everything that changes it, and this file turns what happens on the deck
// into work for amp.js and paints the keys and the strip from what amp.js knows.

import streamDeck, { SingletonAction } from "@elgato/streamdeck";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Amp, FRESH_MS, MUTE_OFFSET_DB, isMuteOffset } from "./amp.js";
import { DEFAULT_IDLE_CLOSE_MS, ElementIV, LOW_GAIN_MAX_DB, MAX_VOLUME_DB, PRODUCT } from "./device.js";
import { OUTPUTS, addChanges, inUse, isAlive, isEmptyHome, leadsBack, setsOnlyALevel } from "./home.js";
import { followsApp, keyImageFor } from "./key-image.js";
import { FlightRecorder } from "./recorder.js";
import { MODES_PROFILE } from "./modes-page.js";
import { runSelfTest } from "./selftest.js";
import { ACTIVE, buildPatch, currentValue, resolvePath } from "./settings.js";
import { Store } from "./store.js";
import { backgroundFor } from "./strip-background.js";
import { nextStep, parseTarget, preview } from "./volume.js";

const PLUGIN_UUID = "com.awot.element-iv";
const UUID = {
  volume: `${PLUGIN_UUID}.volume`,
  output: `${PLUGIN_UUID}.output`,
  input: `${PLUGIN_UUID}.input`,
  mute: `${PLUGIN_UUID}.mute`,
  loudness: `${PLUGIN_UUID}.loudness`,
  crossfeed: `${PLUGIN_UUID}.crossfeed`,
  dacFilter: `${PLUGIN_UUID}.dac-filter`,
  led: `${PLUGIN_UUID}.led`,
  profile: `${PLUGIN_UUID}.profile`,
  mode: `${PLUGIN_UUID}.scene`, // its name until 1.7.2; the id stays, or keys made then would be lost
  setVolume: `${PLUGIN_UUID}.set-volume`,
  sendJson: `${PLUGIN_UUID}.send-json`,
  page: `${PLUGIN_UUID}.page`,
};

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const inPlugin = (file) => path.join(PLUGIN_DIR, file);
const LAST_RESPONSE_FILE = inPlugin("last-response.json");
// Bump when the protocol layer changes in a way that could change the self-test's answers;
// a result remembered from an older schema is tested again instead of trusted.
const CAPABILITIES_SCHEMA = 2;

const log = streamDeck.logger;
log.setLevel("info"); // "Detailed log" in the Volume dial's panel raises it to debug
const recorder = new FlightRecorder(log);
const device = new ElementIV({ logger: recorder });
const amp = new Amp(device, log);
const store = await new Store(inPlugin("state.json")).load();

// How this firmware wants settings written; refined by the self-test.
let caps = { partialUpdates: true, valueForm: "bare", audition: true };

// ---- Texts and small helpers --------------------------------------------------

// Volume bar: green → amber → red → dark red as you approach high gain. While the output is
// muted the bar is grey and the text red; the words and the level stay the same.
const BAR_FILL = "0:#2e9e5b,0.55:#e0b23a,0.82:#d9462b,1:#7a1d12";
const BAR_FILL_MUTED = "0:#5a5a60,1:#5a5a60";
const BAR_BG = "#2b2b2b";
const BAR_FLOOR_DB = -80; // bottom of the bar; below this is effectively silent
const TEXT = "#ffffff";
const TEXT_MUTED = "#ff3b47";
// A key's symbol without its tile (on black, say) has nothing but its own colour to show the
// state with. The keys whose symbol is much the same drawing in both states colour it: Mute,
// Mode, EQ Profile, Loudness and Crossfeed. (Output, Input, the DAC filter and the LED show a
// different drawing for each state.)
const SYMBOL_MUTED = TEXT_MUTED; // the red the strip turns
const SYMBOL_ACTIVE = "#ffa62b"; // the amber of the lit tiles

function pctFor(vol) {
  const pct = ((vol - BAR_FLOOR_DB) / (MAX_VOLUME_DB - BAR_FLOOR_DB)) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function fmtVol(vol) {
  if (vol == null || !Number.isFinite(vol)) return "—";
  return `${vol > 0 ? "+" : ""}${vol.toFixed(1)} dB`;
}

/** A level as a key label: no ".0" where there is nothing after the point. */
const levelTitle = (level) => `${Number.isInteger(level) ? level : level.toFixed(1)} dB`;

// Key labels are bottom-aligned by the manifest. A trailing blank line lifts them one line
// (about 12 px at the keys' 10 pt) so they sit inside the tile rather than on its lower rim.
const TITLE_LIFT = "\n";
const lifted = (title) => (title ? title + TITLE_LIFT : title);

const OUTPUT_NAME = { Headphone: "Headphones", RCA: "Speakers" };
const OUTPUT_SHORT = { Headphone: "Phones", RCA: "Speakers" };
const isOutput = (v) => v === "Headphone" || v === "RCA";

function shortError(err) {
  switch (err?.code) {
    case "PORT_BUSY":
      return "Port busy";
    case "NOT_FOUND":
    case "PORT_NOT_FOUND":
    case "CLOSED":
    case "WRITE_FAILED":
      return "No device";
    case "TIMEOUT":
      return "No reply";
    case "NO_SERIALPORT":
      return "npm install";
    default:
      return "Error";
  }
}

/** Break a profile name into key-sized lines. */
function wrapTitle(text, width = 9) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    if (line && (line + " " + w).length > width) {
      lines.push(line);
      line = w;
    } else {
      line = line ? `${line} ${w}` : w;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, 3).join("\n");
}

// A picture that cannot be loaded is looked at again every few seconds; say so once, not every
// time. Showing the action again or changing its settings starts over.
const complaints = new Map(); // action id → messages already given
function complain(action, message) {
  const given = complaints.get(action.id) ?? new Set();
  complaints.set(action.id, given);
  if (given.has(message)) return;
  given.add(message);
  log.error(message);
  send(action.showAlert());
}

/** Sends to the deck without waiting; a failure there is worth a line in the log, not more. */
const send = (promise) => void promise.catch((err) => log.warn(`Stream Deck: ${err?.message ?? err}`));

/**
 * The instances of an action that can be drawn on. Steps inside a Multi Action are left out:
 * the state they show there is the one the user picked for that step.
 */
const onDeck = (singleton) => [...singleton.actions].filter((a) => !(a.isKey() && a.isInMultiAction()));

/** The state picked for this step of a Multi Action, or undefined for an ordinary key press. */
const desiredState = (ev) => (ev.payload.isInMultiAction && Number.isInteger(ev.payload.userDesiredState) ? ev.payload.userDesiredState : undefined);

/**
 * Runs what the user asked for and resolves with whether it worked. A failure is logged and
 * flagged on the key or dial that was used; success shows by itself. Then whatever else is on
 * the deck and not up to date is read again, once nobody has used it for `quietMs`.
 */
async function attempt(action, what, fn, quietMs) {
  try {
    await fn();
    amp.refreshSoon(FRESH_MS, quietMs);
    return true;
  } catch (err) {
    log.error(`${what}: ${err?.message ?? err}`);
    if (!["NOT_FOUND", "PORT_NOT_FOUND", "PORT_BUSY", "NO_SERIALPORT"].includes(err?.code)) recorder.dump();
    send(action.showAlert());
    return false;
  }
}

/** Writes one setting. `temporary` settings go through Audition, which spares the amp's flash. */
async function writeSetting(cfg, settingPath, value, { temporary = false } = {}) {
  await device.applySettings(buildPatch(cfg, settingPath, value, caps), temporary && caps.audition !== false ? "audition" : "update");
}

/**
 * Turns an output that is not live yet down to `cap` if it is above it, so that nothing is
 * heard at the old level. Throws when that does not work; then nothing may be switched.
 */
async function lowerBeforeSwitch(mode, cap, known) {
  if (cap === null) return;
  const level = known ?? (await amp.readVolume(mode)); // known: read a moment ago, by whoever asks
  if (level <= cap) return;
  log.info(`${OUTPUT_NAME[mode]} are at ${fmtVol(level)}; lowering to ${fmtVol(cap)} before switching`);
  const now = await amp.moveVolume(mode, cap, cap);
  if (now > cap + 0.25) throw new Error(`could not lower the ${OUTPUT_NAME[mode]} to ${fmtVol(cap)} (still ${fmtVol(now)}); not switching`);
}

/** The level an output may come on at (null = leave it). Headphones never come on above -40 dB unless told otherwise. */
function startCap(settings, mode) {
  const raw = mode === "Headphone" ? settings.hpCap ?? "-40" : settings.rcaCap ?? "none";
  if (raw === "none" || raw === "") return null;
  const cap = parseFloat(raw);
  return Number.isFinite(cap) ? Math.min(cap, MAX_VOLUME_DB) : null;
}

// ---- Painting -------------------------------------------------------------------

// Everything on the deck is painted from what amp.js knows. Its events mark what is out of
// date, and one pass paints it. That pass waits for setImmediate, i.e. until the code that
// received the reading has finished with it: a volume step, for one, is taken off what is
// still to be turned just after its level arrives, and painting in between would count it twice.
const dirty = new Set();

function repaint(part) {
  if (dirty.size === 0) {
    setImmediate(() => {
      const parts = new Set(dirty);
      dirty.clear();
      const settingsChanged = parts.has("config") || parts.has("claim");
      volumeDial.paintAll();
      if (settingsChanged) for (const k of settingKeys) k.paintAll();
      if (settingsChanged || parts.has("profiles")) profileKey.paintAll();
      if (settingsChanged || parts.has("profiles") || (parts.has("volume") && modeKey.usesLevel)) modeKey.paintAll();
    });
  }
  dirty.add(part);
}
for (const part of ["config", "volume", "profiles", "claim", "link"]) amp.on(part, () => repaint(part));

/**
 * Drawing takes a while, and one request can overtake another: of several for the same key,
 * only the newest may reach it.
 */
class Newest {
  #requests = new Map(); // action id → its latest request

  /** Starts a request; the function returned tells whether it is still the newest one. */
  begin(actionId) {
    const request = {};
    this.#requests.set(actionId, request);
    return () => this.#requests.get(actionId) === request;
  }

  forget(actionId) {
    this.#requests.delete(actionId);
  }
}

/**
 * Applies the user's choice of key look to an action: the plugin's own tiles (default),
 * or the symbol on black / the Stream Deck app's key background / a colour / a picture,
 * or the user's own picture per state. One image per state is sent with setImage, so
 * setState keeps working as before. `files` are the image files for each state, as in key-image.js.
 */
class KeyLook {
  #applied = new Map(); // action id → { sig, at, images }
  #newest = new Newest();

  forget(actionId) {
    this.#applied.delete(actionId);
    this.#newest.forget(actionId);
  }

  async apply(action, files, settings = {}, { force = false } = {}) {
    if (!action.isKey() || action.isInMultiAction()) return;
    const sig = JSON.stringify(settings);
    const prev = this.#applied.get(action.id);
    if (!force && prev && prev.sig === sig && !(followsApp(settings) && Date.now() - prev.at > 3000)) return;
    const stillWanted = this.#newest.begin(action.id);
    const ctx = { pluginDir: PLUGIN_DIR, actionUuid: action.manifestId, column: action.coordinates?.column ?? 0, row: action.coordinates?.row ?? 0, deviceId: action.device?.id, settings };
    const images = [];
    for (let i = 0; i < files.length; i++) {
      try {
        images.push(await keyImageFor(settings, i, files[i], ctx));
      } catch (err) {
        complain(action, `${action.manifestId}: key picture for state ${i}: ${err?.message ?? err}`);
        images.push(await keyImageFor({}, i, files[i]).catch(() => null)); // the plugin's own key instead
      }
    }
    if (!stillWanted()) return; // the user has chosen something else since, or the key is gone
    const changed = !prev || prev.sig !== sig || images.some((img, i) => img !== prev.images[i]);
    this.#applied.set(action.id, { sig, at: Date.now(), images });
    if (!changed) return;
    for (let i = 0; i < images.length; i++) {
      send(action.setImage(images[i] ?? undefined, images.length > 1 ? { state: i } : undefined));
    }
  }
}

/** What every key has in common: its settings, its look, and being painted when it appears. */
class DeckKey extends SingletonAction {
  #settings = new Map(); // action id → settings as the app stores them
  #look = new KeyLook();
  #glyphs;
  #tints;

  /**
   * `glyphs`: the symbol alone, one file per state; `tints`: its colour in that state when it
   * stands without its tile (none: as it was drawn). A key whose look depends on its settings
   * overrides images() instead.
   */
  constructor(uuid, glyphs = [], tints = []) {
    super();
    this.manifestId = uuid;
    this.#glyphs = glyphs;
    this.#tints = tints;
  }

  /** The image files for each state of a key with these settings: { glyph, tile, tint }, as in key-image.js. */
  images() {
    return this.#glyphs.map((glyph, state) => ({ glyph: inPlugin(glyph), tint: this.#tints[state] }));
  }

  #applyLook(action, settings, options) {
    send(this.#look.apply(action, this.images(settings), settings, options));
  }

  settingsOf(action) {
    return this.#settings.get(action.id) ?? {};
  }

  /** Subclasses draw state and title here. */
  paint() {}

  paintAll() {
    for (const action of onDeck(this)) if (action.isKey()) this.paint(action, this.settingsOf(action));
  }

  /** Re-reads the Stream Deck app's background for keys that follow it. */
  followApp() {
    for (const action of onDeck(this)) if (followsApp(this.settingsOf(action))) this.#applyLook(action, this.settingsOf(action));
  }

  #show(ev, force) {
    const settings = ev.payload.settings ?? {};
    this.#settings.set(ev.action.id, settings);
    complaints.delete(ev.action.id);
    if (!ev.action.isKey() || ev.action.isInMultiAction()) return;
    this.paint(ev.action, settings); // from the last readings, at once
    this.#applyLook(ev.action, settings, { force });
  }

  onWillAppear(ev) {
    this.#look.forget(ev.action.id);
    this.#show(ev, false);
    amp.refreshSoon();
  }

  onDidReceiveSettings(ev) {
    this.#show(ev, true);
  }

  onWillDisappear(ev) {
    this.#settings.delete(ev.action.id);
    this.#look.forget(ev.action.id);
  }
}

// ---- Volume dial -------------------------------------------------------------

const GESTURES = {
  mute: "Mute / unmute",
  output: "Switch output",
  refresh: "Re-read from the amp",
  none: undefined, // not listed in the app
};

class VolumeDial extends SingletonAction {
  manifestId = UUID.volume;
  #settings = new Map(); // action id → normalized settings
  // action id → what was turned and not yet applied:
  //   db        how far, in dB (what is on its way to the amp included)
  //   running   whether it is being applied right now, and then
  //   output    which output it is for (null until the first step has found out)
  //   at        when the amp last confirmed which output is live and how loud
  //   misses    steps in a row without effect;  failedAt  when a turn last failed
  #turns = new Map();
  #painted = new Map(); // action id → the strip content last sent, as JSON
  #bg = new Map(); // action id → the background last sent
  #newestBg = new Newest();
  #status = null; // shown instead of the level while the port is being probed

  #normalize(raw = {}) {
    const step = parseFloat(raw.step);
    const max = parseFloat(raw.maxVolume);
    const gesture = (value, fallback) => (Object.hasOwn(GESTURES, value) ? value : fallback);
    return {
      mode: isOutput(raw.mode) ? raw.mode : "auto",
      step: Number.isFinite(step) && step > 0 ? step : 1,
      maxVolume: Number.isFinite(max) ? Math.min(max, MAX_VOLUME_DB) : LOW_GAIN_MAX_DB,
      press: gesture(raw.press, "mute"),
      tap: gesture(raw.tap, "refresh"),
      hold: gesture(raw.hold, "refresh"),
      background: ["app", "black", "tile", "color", "image"].includes(raw.background) ? raw.background : "app",
      bgColor: typeof raw.bgColor === "string" ? raw.bgColor : "",
      bgImage: typeof raw.bgImage === "string" ? raw.bgImage : "",
      raw,
    };
  }

  #remember(ev) {
    const s = this.#normalize(ev.payload.settings);
    this.#settings.set(ev.action.id, s);
    return s;
  }

  /** The output a dial drives. "auto" follows whichever is live. */
  #modeOf(s) {
    return s.mode === "auto" ? amp.activeOutput : s.mode;
  }

  modesInUse() {
    return [...new Set([...this.#settings.values()].map((s) => this.#modeOf(s)))];
  }

  /**
   * The lowest ceiling of the dials that turn this output, and the top of low gain when no dial
   * does. A way back from a mode turns nothing up above it: what the deck raises by itself keeps
   * to the ceiling the user gave the deck.
   */
  ceilingFor(output) {
    const ceilings = [...this.#settings.values()].filter((s) => s.mode === "auto" || s.mode === output).map((s) => s.maxVolume);
    return Math.min(LOW_GAIN_MAX_DB, ...ceilings);
  }

  // ---- Strip (layouts/volume.json: which output, the level, the bar; all centred, no icon)

  /** Shows a short text on every dial instead of the level (null = the level again). */
  status(text) {
    this.#status = text;
    this.paintAll();
  }

  paintAll() {
    for (const action of onDeck(this)) this.paint(action);
  }

  paint(action) {
    const s = this.#settings.get(action.id);
    if (!s || !action.isDial()) return;
    const mode = s.mode === "auto" ? amp.shownOutput : s.mode;
    const turn = this.#turns.get(action.id);
    const turned = turn && (turn.output ?? mode) === mode ? turn.db : 0;
    const level = preview(amp.volume[mode], turned, s.maxVolume);
    const problem = this.#status ?? (amp.error ? shortError(amp.error) : null);
    const muted = !problem && amp.muted(mode);
    const color = muted ? TEXT_MUTED : TEXT;
    const strip = {
      label: { value: OUTPUT_NAME[mode], color },
      value: { value: problem ?? fmtVol(level), color },
      indicator: { value: problem || level == null ? 0 : pctFor(level), bar_bg_c: BAR_BG, bar_fill_c: muted ? BAR_FILL_MUTED : BAR_FILL },
    };
    const json = JSON.stringify(strip);
    if (this.#painted.get(action.id) === json) return;
    this.#painted.set(action.id, json);
    send(action.setFeedback(strip));
  }

  /** Sends the strip segment's background if it is not the one already there; black, with a warning, if a picture can't be loaded. */
  async #dress(action, s) {
    const stillWanted = this.#newestBg.begin(action.id);
    const ctx = { pluginDir: PLUGIN_DIR, actionUuid: UUID.volume, column: action.coordinates?.column ?? 0, deviceId: action.device?.id, settings: s.raw };
    let value;
    try {
      value = await backgroundFor(s, ctx);
    } catch (err) {
      complain(action, `Volume dial background: ${err?.message ?? err}`);
      value = await backgroundFor({ background: "black" });
    }
    if (!stillWanted() || this.#bg.get(action.id) === value) return;
    this.#bg.set(action.id, value);
    send(action.setFeedback({ bg: value }));
  }

  /** Re-reads the Stream Deck app's background for dials that follow it. */
  followApp() {
    for (const action of onDeck(this)) {
      const s = this.#settings.get(action.id);
      if (s?.background === "app") send(this.#dress(action, s));
    }
  }

  #show(ev) {
    if (!ev.action.isDial()) return;
    const s = this.#remember(ev);
    complaints.delete(ev.action.id);
    this.paint(ev.action);
    send(ev.action.setTriggerDescription({ rotate: "Volume up / down", push: GESTURES[s.press], touch: GESTURES[s.tap], longTouch: GESTURES[s.hold] }));
    send(this.#dress(ev.action, s));
  }

  onWillAppear(ev) {
    this.#painted.delete(ev.action.id); // a fresh strip: send everything
    this.#bg.delete(ev.action.id);
    this.#show(ev);
    amp.refreshSoon();
  }

  onDidReceiveSettings(ev) {
    this.#show(ev);
    amp.refreshSoon(); // it may have been pointed at the other output
  }

  onWillDisappear(ev) {
    for (const map of [this.#settings, this.#turns, this.#painted, this.#bg]) map.delete(ev.action.id);
    this.#newestBg.forget(ev.action.id);
  }

  // ---- Turning

  onDialRotate(ev) {
    const s = this.#remember(ev);
    let turn = this.#turns.get(ev.action.id);
    if (!turn) this.#turns.set(ev.action.id, (turn = { db: 0, running: false, output: null, at: 0, misses: 0, failedAt: 0 }));
    if (amp.error && Date.now() - turn.failedAt < 1000) return; // one warning per turn, not one per tick
    turn.db += ev.payload.ticks * s.step;
    // While the amp cannot be reached, turning up is not saved up to come all at once later.
    if (amp.error) turn.db = Math.min(turn.db, s.step);
    // While the level is known for certain, turning past the end is not saved up: the first
    // tick back has to be heard.
    const mode = this.#modeOf(s);
    if (Date.now() - turn.at < FRESH_MS && amp.volume[mode] !== null) turn.db = preview(amp.volume[mode], turn.db, s.maxVolume) - amp.volume[mode];
    this.paint(ev.action); // the strip follows the hand, the amp follows the strip
    if (!turn.running) this.#drive(ev.action, turn);
  }

  /** Applies what has been turned, in as few commands as possible: ticks that arrive during one command go into the next. */
  async #drive(action, turn) {
    Object.assign(turn, { running: true, output: null, misses: 0 });
    const ok = await attempt(
      action,
      "Volume",
      async () => {
        while (Math.abs(turn.db) >= 0.5) await amp.operate(() => this.#step(action.id, turn));
      },
      1000, // not between two ticks of a slow turn
    );
    if (!ok) turn.failedAt = Date.now();
    Object.assign(turn, { db: 0, running: false, output: null });
    this.paint(action);
  }

  async #step(actionId, turn) {
    const s = this.#settings.get(actionId);
    if (!s) return void (turn.db = 0); // the dial left the deck
    // After a pause, somebody may have used the amp itself: ask which output is live.
    const first = turn.output === null;
    if (first && s.mode === "auto" && Date.now() - turn.at >= FRESH_MS) await amp.readConfig(FRESH_MS);
    const mode = this.#modeOf(s);
    // The other output went live in the middle of the turn (the Output key, a Mode key): turning
    // up was not meant for that one. Turning down is welcome anywhere.
    const other = mode !== turn.output;
    if (other && !first) turn.db = Math.min(turn.db, 0);
    turn.output = mode;
    // Before turning up, also ask how loud it is: the ceiling has to hold against the real
    // level, not a remembered one. Turning down does without, so it takes effect sooner.
    if (amp.volume[mode] === null || turn.db > 0) await amp.readVolume(mode, other ? FRESH_MS : Infinity);
    const delta = nextStep(amp.volume[mode], turn.db, s.maxVolume);
    turn.at = Date.now();
    if (delta === 0) return void (turn.db = 0); // at the ceiling or the floor: drop the rest of this turn
    const applied = await amp.stepVolume(mode, delta);
    turn.db -= applied;
    turn.at = Date.now();
    if (applied !== 0) turn.misses = 0;
    else if (++turn.misses > 2) throw new Error("the amp does not react to volume commands");
  }

  // ---- Press, tap, long touch

  async onDialDown(ev) {
    await this.#gesture(ev, "press");
  }

  async onTouchTap(ev) {
    await this.#gesture(ev, ev.payload.hold ? "hold" : "tap");
  }

  async #gesture(ev, which) {
    const s = this.#remember(ev);
    const what = s[which];
    if (what === "none") return;
    await attempt(ev.action, GESTURES[what], async () => {
      if (what === "mute") await muteKey.run({ output: s.mode === "auto" ? undefined : s.mode });
      else if (what === "output") await outputKey.run({ settings: s.raw });
      else await amp.refresh(0);
    });
  }
}

// ---- Setting keys (toggle / cycle one device setting) ------------------------

/**
 * One key per device setting. `path` addresses a leaf in the Describe tree (ACTIVE
 * stands for the output that is currently live); pressing the key moves to the next
 * entry of `values`, which are in the order of the key's states. The state follows the
 * device, re-read after every change, so it stays right even when the setting is changed in
 * Core or on the knob. `label` is the text on the key: always the same one ("" for none), or
 * a function of the value.
 *
 * Keys show nothing on success (the key's own state and the strip already reflect the
 * result); only a failure is flagged, with the Stream Deck app's warning overlay.
 */
class SettingKey extends DeckKey {
  constructor(spec) {
    super(spec.uuid, spec.glyphs, spec.tints);
    this.spec = spec;
  }

  stateFor(value) {
    return Math.max(0, this.spec.values.findIndex((v) => String(v) === String(value)));
  }

  /** The value to change to: the one picked for a Multi Action step, or the next one in turn. */
  target(cur, desired) {
    if (desired !== undefined) return this.spec.values[desired] ?? cur;
    const idx = this.spec.values.findIndex((v) => String(v) === String(cur));
    return this.spec.values[(idx + 1) % this.spec.values.length];
  }

  /** Runs after the new value is known and before it is written. Subclasses may throw to abort. */
  async beforeApply() {}

  paint(action) {
    const { label } = this.spec;
    const value = amp.shown(resolvePath(this.spec.path, amp.shownOutput));
    if (typeof label === "string") send(action.setTitle(lifted(label)));
    if (value === undefined) return; // nothing read yet: leave what the app shows from last time
    send(action.setState(this.stateFor(value)));
    if (typeof label === "function") send(action.setTitle(lifted(label(value))));
  }

  async onKeyDown(ev) {
    await attempt(ev.action, this.spec.name, () => this.run({ desired: desiredState(ev), settings: ev.payload.settings ?? {} }));
  }

  /**
   * Changes the setting: to the `desired` state, or to the next one. `output` overrides "the
   * live output" for per-output settings. The expected result shows at once, worked out from
   * the last reading; if that was an old one, a new one is taken first and corrects the key.
   */
  async run({ desired, settings = {}, output } = {}) {
    const claim = amp.claim();
    try {
      this.expect(claim, desired, output);
      await amp.operate(async () => {
        const cfg = await amp.readConfig(FRESH_MS);
        if (await this.apply(cfg, { desired, settings, mode: output ?? amp.activeOutput, claim })) await amp.readConfig();
      });
    } finally {
      claim.release();
    }
  }

  /** Shows on `claim` what a change to `desired` will most likely lead to, going by the last reading. */
  expect(claim, desired, output) {
    const mode = output ?? amp.shownOutput;
    const p = resolvePath(this.spec.path, mode);
    const last = amp.shown(p);
    if (last !== undefined && !amp.error) claim.show(p, this.target(last, desired, mode));
  }

  /** Where the setting is for output `mode` in this configuration; throws when the firmware has no such setting. */
  locate(cfg, mode) {
    const p = resolvePath(this.spec.path, mode);
    const cur = currentValue(cfg, p);
    if (cur === undefined) throw new Error(`setting ${p.join(" → ")} not found in Describe`);
    return { p, cur };
  }

  /**
   * The change itself, for use inside an operation (run() is one; a Mode key's is another).
   * `cfg` has to be a reading taken in that operation. Resolves with whether anything was written.
   */
  async apply(cfg, { desired, settings = {}, mode, claim }) {
    const { p, cur } = this.locate(cfg, mode);
    const next = this.target(cur, desired, mode);
    claim.show(p, next);
    if (String(next) === String(cur)) return false; // already so (a Multi Action step, a Mode key)
    await this.beforeApply(cur, next, { settings, mode });
    log.info(`${this.spec.name}: ${p.join(" → ")} ${JSON.stringify(cur)} → ${JSON.stringify(next)}`);
    await writeSetting(cfg, p, next, { temporary: this.spec.temporary });
    return true;
  }
}

/** Before making an output live, turns it down to a safe level if it is above it (while it is still silent). */
class OutputKey extends SettingKey {
  async beforeApply(cur, next, { settings }) {
    if (isOutput(next)) await lowerBeforeSwitch(next, startCap(settings, next));
  }
}

/**
 * Mute pushes the Output Offset all the way down, so the volume setting stays as it is, and
 * remembers the offset that was there. On disk, before it is overwritten: after a restart
 * while muted, guessing "0 dB" could come back louder than the user ever had it.
 */
class MuteKey extends SettingKey {
  stateFor(value) {
    return isMuteOffset(value) ? 1 : 0;
  }

  target(cur, desired, mode) {
    const mute = desired === undefined ? !isMuteOffset(cur) : desired === 1;
    if (mute) return isMuteOffset(cur) ? cur : MUTE_OFFSET_DB;
    if (!isMuteOffset(cur)) return cur;
    const before = Number(store.get("offsetBeforeMute", {})[mode] ?? 0);
    return Number.isFinite(before) && !isMuteOffset(before) ? before : 0;
  }

  async beforeApply(cur, next, { mode }) {
    if (!isMuteOffset(next)) return;
    await store.set("offsetBeforeMute", { ...store.get("offsetBeforeMute", {}), [mode]: Number(cur) }).catch((err) => log.warn(`state.json: ${err.message}`));
  }
}

/** The LED has more than one way of being on (always, standby after 5 minutes, with the screen); off and on again keeps the user's. */
class LedKey extends SettingKey {
  stateFor(value) {
    return String(value) === "OFF" ? 1 : 0;
  }

  target(cur, desired) {
    const on = desired === undefined ? String(cur) === "OFF" : desired === 0;
    if (!on) return "OFF";
    return String(cur) === "OFF" ? store.get("ledOnMode", "ON") : cur;
  }

  async beforeApply(cur, next) {
    if (next === "OFF") await store.set("ledOnMode", String(cur)).catch((err) => log.warn(`state.json: ${err.message}`));
  }
}

const outputKey = new OutputKey({
  uuid: UUID.output,
  name: "Output",
  glyphs: ["imgs/actions/output/headphones-glyph@2x.png", "imgs/actions/output/speakers-glyph@2x.png"],
  path: ["General", "Output Mode"],
  values: ["Headphone", "RCA"],
  label: "", // the picture says which output is live
});

const muteKey = new MuteKey({
  uuid: UUID.mute,
  name: "Mute",
  glyphs: ["imgs/actions/mute/unmuted-glyph@2x.png", "imgs/actions/mute/muted-glyph@2x.png"],
  tints: [null, SYMBOL_MUTED],
  path: ["DSP", ACTIVE, "Output Offset", "Offset"],
  values: [0, MUTE_OFFSET_DB],
  temporary: true,
  label: "", // the red tile with the struck-out speaker says it
});

const loudnessKey = new SettingKey({
  uuid: UUID.loudness,
  name: "Loudness",
  glyphs: ["imgs/actions/loudness/off-glyph@2x.png", "imgs/actions/loudness/on-glyph@2x.png"],
  tints: [null, SYMBOL_ACTIVE],
  path: ["DSP", ACTIVE, "Loudness", "Enabled"],
  values: ["OFF", "ON"],
  label: "Loudness", // no "on" or "off": the amber tile says it
});

const crossfeedKey = new SettingKey({
  uuid: UUID.crossfeed,
  name: "Crossfeed",
  glyphs: ["imgs/actions/crossfeed/off-glyph@2x.png", "imgs/actions/crossfeed/on-glyph@2x.png"],
  tints: [null, SYMBOL_ACTIVE],
  path: ["DSP", ACTIVE, "Crossfeed", "Enabled"],
  values: ["OFF", "ON"],
  label: "Crossfeed",
});

const ledKey = new LedKey({
  uuid: UUID.led,
  name: "LED",
  glyphs: ["imgs/actions/led/on-glyph@2x.png", "imgs/actions/led/off-glyph@2x.png"],
  path: ["UI", "LED Mode"],
  values: ["ON", "OFF"],
  label: "", // the lit tile says whether it is on
});

const settingKeys = [
  outputKey,
  new SettingKey({
    uuid: UUID.input,
    name: "Input",
    glyphs: ["imgs/actions/input/usb-glyph@2x.png", "imgs/actions/input/optical-glyph@2x.png"],
    path: ["General", "Input Mode"],
    values: ["USB", "SPDIF"],
    label: "", // the picture says which input is live
  }),
  muteKey,
  loudnessKey,
  crossfeedKey,
  new SettingKey({
    uuid: UUID.dacFilter,
    name: "DAC filter",
    glyphs: ["imgs/actions/dac-filter/fast-glyph@2x.png", "imgs/actions/dac-filter/slow-glyph@2x.png", "imgs/actions/dac-filter/minphase-glyph@2x.png"],
    path: ["DAC", "DAC Filter"],
    values: ["FAST ROLLOFF", "SLOW ROLLOFF", "MIN PHASE"], // one impulse-response picture per filter
    label: (v) => ({ "FAST ROLLOFF": "Fast", "SLOW ROLLOFF": "Slow", "MIN PHASE": "Min phase" })[v] ?? "Filter",
  }),
  ledKey,
];

// ---- EQ profiles -------------------------------------------------------------

const findProfile = (id) => amp.profiles.find((p) => String(p.ID) === String(id)) ?? null;

/** The name to show for a profile: the device's, or the last one it gave while the amp is away. */
const profileName = (id) => findProfile(id)?.Name ?? (amp.profilesAt ? null : store.get("profileNames", {})[String(id)] ?? null);

amp.on("profiles", () => {
  store.set("profileNames", Object.fromEntries(amp.profiles.map((p) => [String(p.ID), p.Name]))).catch((err) => log.warn(`state.json: ${err.message}`));
});

class ProfileKey extends DeckKey {
  constructor() {
    super(UUID.profile, ["imgs/actions/profile/inactive-glyph@2x.png", "imgs/actions/profile/active-glyph@2x.png"], [null, SYMBOL_ACTIVE]);
  }

  paint(action, settings) {
    const id = settings.profileId ?? "";
    const profile = id === "" ? null : findProfile(id);
    const title = id === "" ? "Pick a\nprofile" : profileName(id) ?? (amp.profilesAt ? "Profile\nmissing" : "EQ");
    send(action.setTitle(lifted(title.includes("\n") ? title : wrapTitle(title))));
    send(action.setState(profile && amp.profileActive(profile) ? 1 : 0));
  }

  async onKeyDown(ev) {
    const id = ev.payload.settings?.profileId ?? "";
    await attempt(ev.action, "EQ profile", async () => {
      if (id === "") throw new Error("no profile chosen for this key");
      const claim = amp.claim();
      try {
        const known = findProfile(id);
        if (known && !amp.error) claim.show(amp.profilePath(known.Type), known.ID);
        await amp.operate(async () => {
          await device.activateProfile(id);
          await amp.readProfiles();
          await amp.readConfig(); // a profile can bring its own loudness, crossfeed and offset
        });
      } finally {
        claim.release();
      }
    });
  }
}

// ---- Mode key -----------------------------------------------------------------

const MODE_SYMBOLS = ["tiles", "game", "music", "pc", "movies", "night"]; // folders in imgs/actions/mode; the first until the user picks one

// What a mode can switch on or off besides: the setting of that name in the panel, the key
// that knows how, and which of the key's states is which (as picked for a Multi Action step).
const MODE_SWITCHES = [
  ["loudness", loudnessKey, { ON: 1, OFF: 0 }],
  ["crossfeed", crossfeedKey, { ON: 1, OFF: 0 }],
  ["led", ledKey, { ON: 0, OFF: 1 }],
];

/**
 * Input, output, EQ profile and volume in one press, e.g. "Game" = optical + headphones at
 * -45 dB; and loudness, crossfeed and the LED on or off, e.g. "Night". Parts left open stay
 * as they are. Lit while every part it sets (the level aside, which is the dial's business)
 * is what the amp has.
 *
 * The user picks a symbol for each key. It fills the key; if the user gives the key a title as
 * well, it is smaller and the title goes under it, and smaller still for a title of two lines.
 * The title is a setting of ours, not the app's own title field: that one overrules setTitle,
 * sits on the tile's lower rim, and the plugin hears of it only when it is changed.
 *
 * (Its settings are still called scene…, for the same reason as its id.)
 */
class ModeKey extends DeckKey {
  constructor() {
    super(UUID.mode);
  }

  /** The title as it goes on the key: ten letters to a line. */
  static title = (settings) => wrapTitle(String(settings.title ?? "").trim(), 10);

  images(settings) {
    const symbol = MODE_SYMBOLS.includes(settings.symbol) ? settings.symbol : MODE_SYMBOLS[0];
    const lines = ModeKey.title(settings).split("\n").filter(Boolean).length;
    const size = ["", "-titled"][lines] ?? "-titled2"; // the drawing as large as the title lets it be (imgs/actions/mode)
    return ["inactive", "active"].map((state) => {
      const file = `imgs/actions/mode/${symbol}/${state}${size}`;
      return { glyph: inPlugin(`${file}-glyph@2x.png`), tile: inPlugin(`${file}@2x.png`), tint: state === "active" ? SYMBOL_ACTIVE : null };
    });
  }

  static parts(settings) {
    const level = String(settings.sceneVolume ?? "").trim();
    const profileId = settings.sceneProfile ?? "";
    return {
      input: ["USB", "SPDIF"].includes(settings.sceneInput) ? settings.sceneInput : null,
      output: isOutput(settings.sceneOutput) ? settings.sceneOutput : null,
      profileId: profileId === "" || profileId === "keep" ? null : profileId,
      target: level === "" ? null : parseTarget(level),
      badLevel: level !== "" && parseTarget(level) === null,
      switches: MODE_SWITCHES.filter(([name, , states]) => Object.hasOwn(states, settings[name])).map(([name, key, states]) => ({ name, on: settings[name] === "ON", key, desired: states[settings[name]] })),
    };
  }

  static isEmpty = ({ input, output, profileId, target, switches }) => !input && !output && profileId === null && target === null && switches.length === 0;

  /** What a mode sets, without how its key looks: this is what is remembered of the mode that was set last. */
  static what = (settings) => Object.fromEntries(MODE_FIELDS.filter((name) => settings[name] !== undefined).map((name) => [name, settings[name]]));

  /** Modes need the profile list when one of them sets a profile. */
  get usesProfiles() {
    return onDeck(this).some((a) => ModeKey.parts(this.settingsOf(a)).profileId !== null);
  }

  /** A mode that is nothing but a level is lit by the level, so the level has to be known and its key painted when it changes. */
  get usesLevel() {
    return onDeck(this).some((a) => setsOnlyALevel(ModeKey.parts(this.settingsOf(a))));
  }

  paint(action, settings) {
    // Lit while every part it sets is so. The level is the dial's business, except for a mode
    // that sets nothing else: that one is lit while the live output is at its level.
    send(action.setState(inUse(ModeKey.parts(settings), setupOf(amp.cfg, { shown: true })) ? 1 : 0));
    send(action.setTitle(lifted(ModeKey.title(settings))));
  }

  async onKeyDown(ev) {
    const settings = ev.payload.settings ?? {};
    // A step of a Multi Action sets its mode every time it runs, like every other key there:
    // one that went back on every second run would make the same Multi Action do two things.
    await attempt(ev.action, "Mode", () => this.run(settings, { mayGoBack: !ev.payload.isInMultiAction }));
  }

  /**
   * What a press does. It sets the mode. Or, when the mode is lit already and it is remembered
   * how the amp was set before modes were picked, it goes back to that.
   */
  async run(settings, { mayGoBack = true } = {}) {
    const parts = ModeKey.parts(settings);
    if (parts.badLevel) throw new Error(`"${settings.sceneVolume}" is not a level between -127.5 and 0 dB`);
    if (ModeKey.isEmpty(parts)) throw new Error("nothing chosen for this key");
    // What it will lead to shows at once, one claim per setting, until the amp has confirmed or refused it.
    const claims = [];
    const newClaim = () => claims[claims.push(amp.claim()) - 1];
    const release = () => {
      for (const claim of claims.splice(0)) claim.release();
    };
    const expect = (back, home) => (back ? this.#expectHome(home, newClaim) : this.#expectSet(parts, newClaim));
    try {
      // Going by the last readings; the amp itself is asked below, and what shows is put right if it differs.
      const last = store.get("home", null);
      let back = mayGoBack && !amp.error && leadsBack(parts, last, setupOf(amp.cfg), ModeKey.parts);
      if (!amp.error) expect(back, last);
      else for (const part of parts.switches) part.claim = newClaim();
      await amp.operate(async () => {
        const cfg = await amp.readConfig(FRESH_MS);
        // Whether the mode is in use, and whether anything has been set by hand since the last
        // mode, is asked of the amp and not of what the deck shows.
        const home = store.get("home", null);
        const via = home?.via ? ModeKey.parts(home.via) : null;
        if (parts.profileId !== null || (via !== null && via.profileId !== null)) await amp.readProfiles(FRESH_MS);
        // The level counts for a mode that is nothing else, and for whether a mode with one has anything left to set.
        if (parts.target !== null || (via !== null && setsOnlyALevel(via))) await amp.readVolume(amp.activeOutput, FRESH_MS);
        const now = setupOf(cfg);
        const going = isAlive(home, now, ModeKey.parts);
        const really = mayGoBack && leadsBack(parts, home, now, ModeKey.parts);
        if (really !== back) {
          release();
          expect((back = really), home);
        }
        if (really) {
          await this.#goBack(cfg, home, settings, newClaim);
          await remember(null);
        } else {
          // What a row of modes changes is added up; a mode pressed from anywhere else starts afresh.
          const next = await this.#set(cfg, parts, settings, going ? home : null);
          await remember(isEmptyHome(next) ? null : next);
        }
      });
    } finally {
      release();
    }
  }

  /** Shows what setting the mode will lead to. */
  #expectSet({ input, output, profileId, switches }, newClaim) {
    if (input) newClaim().show(["General", "Input Mode"], input);
    if (output) newClaim().show(["General", "Output Mode"], output);
    const known = profileId === null ? null : findProfile(profileId);
    if (known) newClaim().show(amp.profilePath(known.Type), known.ID);
    for (const part of switches) part.key.expect((part.claim = newClaim()), part.desired, output ?? undefined);
  }

  /** Shows what going back will lead to. */
  #expectHome(home, newClaim) {
    if (home.input) newClaim().show(["General", "Input Mode"], home.input);
    if (home.output) newClaim().show(["General", "Output Mode"], home.output);
    for (const output of OUTPUTS) {
      const part = home.outputs?.[output] ?? {};
      const known = part.profileId == null ? null : findProfile(part.profileId);
      if (known) newClaim().show(amp.profilePath(known.Type), known.ID);
      if (part.loudness !== undefined) loudnessKey.expect(newClaim(), part.loudness ? 1 : 0, output);
      if (part.crossfeed !== undefined) crossfeedKey.expect(newClaim(), part.crossfeed ? 1 : 0, output);
    }
    if (home.led !== undefined) ledKey.expect(newClaim(), home.led ? 0 : 1);
  }

  /** Sets the mode, inside an operation that has just read `cfg`. Resolves with `home` and what this changed, for the way back. */
  async #set(cfg, { input, output, profileId, target, switches }, settings, home) {
    const from = amp.activeOutput;
    const to = output ?? from;
    for (const { key } of switches) key.locate(cfg, to); // a firmware without one of them: stop before anything is switched
    const also = switches.map(({ key, desired }) => `, ${key.spec.name} ${key.spec.values[desired]}`).join("");
    log.info(`Mode: input ${input ?? "as it is"}, output ${output ?? "as it is"}, profile ${profileId === null ? "as it is" : profileName(profileId) ?? profileId}, level ${target === null ? "as it is" : fmtVol(target)}${also}`);
    const cap = target ?? (to === from ? null : startCap(settings, to));
    // How things are now, for the way back. The output we are going to is asked how loud it is
    // if it may be turned down; the one we are leaving, because that is where it comes back to.
    const loud = cap === null ? undefined : await amp.readVolume(to);
    if (to !== from) await amp.readVolume(from, FRESH_MS);
    const before = setupOf(cfg);
    // Quieter first, on the output we are going to, before it can be heard. Then the EQ:
    // the one step that can be refused (a profile deleted in Core), so it comes before
    // anything is switched. Output after that, and louder last.
    await lowerBeforeSwitch(to, cap, loud);
    if (profileId !== null) await device.activateProfile(profileId);
    if (input && currentValue(cfg, ["General", "Input Mode"]) !== input) {
      await writeSetting(cfg, ["General", "Input Mode"], input);
      if (to !== from) cfg = await reread(cfg);
    }
    if (to !== from) await writeSetting(cfg, ["General", "Output Mode"], to);
    if (switches.length > 0) {
      // Each one as its own key does it, on the output that is live by now. An EQ profile can
      // bring its own loudness and crossfeed along, so they are looked at again first.
      const now = await amp.readConfig();
      for (const part of switches) await part.key.apply(now, { desired: part.desired, mode: to, claim: part.claim });
    }
    if (target !== null && amp.volume[to] !== target) await amp.moveVolume(to, target, LOW_GAIN_MAX_DB);
    if (profileId !== null) await amp.readProfiles();
    return addChanges(home, before, setupOf(await amp.readConfig()), ModeKey.what(settings), target !== null);
  }

  /**
   * Back to how the amp was set before modes were picked, in the order a mode is set in:
   * quieter first, the EQ before anything is switched, louder last.
   *
   * The volume is the one thing that is not simply put back, because what is remembered can be
   * many modes old and a level is the one setting that can startle. No output is left louder
   * than it was before the modes. And one is turned up in two cases only: an output that comes
   * back has come on no louder than an output may come on, and is turned up again to where it
   * was set a moment ago; and a level that the mode set last put in place of another is taken
   * back. Neither goes above the dial's ceiling. The level of an output that is not live
   * afterwards is only ever turned down.
   */
  async #goBack(cfg, home, settings, newClaim) {
    const from = amp.activeOutput;
    const to = home.output ?? from;
    const other = to === "RCA" ? "Headphone" : "RCA";
    const [mine, theirs] = [home.outputs?.[to] ?? {}, home.outputs?.[other] ?? {}];
    // What belongs to the output we are leaving is put back while it is still the live one,
    // the way its own keys do it. The rest once the output we end on is live.
    const leaving = [];
    const staying = [];
    for (const [mode, part] of [[other, theirs], [to, mine]]) {
      const switches = to !== from && mode === from ? leaving : staying;
      if (part.loudness !== undefined) switches.push({ key: loudnessKey, desired: part.loudness ? 1 : 0, mode });
      if (part.crossfeed !== undefined) switches.push({ key: crossfeedKey, desired: part.crossfeed ? 1 : 0, mode });
    }
    if (home.led !== undefined) staying.push({ key: ledKey, desired: home.led ? 0 : 1, mode: to });
    for (const { key, mode } of [...leaving, ...staying]) key.locate(cfg, mode); // a firmware without one of them: stop before anything is switched
    log.info("Mode: back to how the amp was set before modes were picked");

    const ceiling = volumeDial.ceilingFor(to);
    const before = mine.level ?? null; // how loud it was before the modes
    let goal = null; // where the output we end on is taken; null: its level is left alone
    if (to !== from) {
      // It comes back: as loud as it is set now, if that is no louder than before the modes,
      // and on the way there no louder than an output may come on.
      const now = await amp.readVolume(to);
      goal = before === null ? now : Math.min(before, now);
      const start = startCap(settings, to);
      await lowerBeforeSwitch(to, start === null ? goal : Math.min(goal, start), now);
    } else if (home.own?.output === to && Number.isFinite(home.own.level)) {
      // It stays, and the mode set last gave it a level of its own: that is taken back.
      goal = Math.min(home.own.level, before ?? home.own.level);
      if ((await amp.readVolume(to, FRESH_MS)) > goal) await amp.moveVolume(to, goal, goal);
    }

    const profiles = mine.profileId != null || theirs.profileId != null;
    if (profiles) {
      await amp.readProfiles(FRESH_MS);
      for (const part of [mine, theirs]) if (part.profileId != null && !findProfile(part.profileId)?.Active) await device.activateProfile(part.profileId);
    }
    if (leaving.length > 0) {
      const now = await amp.readConfig(); // an EQ profile can bring its own loudness and crossfeed along
      for (const { key, desired, mode } of leaving) await key.apply(now, { desired, mode, claim: newClaim() });
    }
    if (home.input && currentValue(cfg, ["General", "Input Mode"]) !== home.input) {
      await writeSetting(cfg, ["General", "Input Mode"], home.input);
      if (to !== from) cfg = await reread(cfg);
    }
    if (to !== from) await writeSetting(cfg, ["General", "Output Mode"], to);
    if (staying.length > 0) {
      const now = await amp.readConfig();
      for (const { key, desired, mode } of staying) await key.apply(now, { desired, mode, claim: newClaim() });
    }
    if (goal !== null && amp.volume[to] < Math.min(goal, ceiling)) await amp.moveVolume(to, Math.min(goal, ceiling), ceiling);
    if (theirs.level != null && (await amp.readVolume(other)) > theirs.level) await amp.moveVolume(other, theirs.level, theirs.level);
    if (profiles) await amp.readProfiles();
    await amp.readConfig();
  }
}

/** The settings of a Mode key that say what it sets. (They are still called scene…, for the same reason as its id.) */
const MODE_FIELDS = ["sceneInput", "sceneOutput", "sceneProfile", "sceneVolume", ...MODE_SWITCHES.map(([name]) => name)];

/**
 * Everything a mode can change, as home.js wants it: as the amp has it in `cfg`, or, for
 * painting, as it is `shown` (with what has just been asked for and not yet confirmed).
 */
function setupOf(cfg, { shown = false } = {}) {
  const value = (settingPath) => (shown ? amp.shown(settingPath) : cfg ? currentValue(cfg, settingPath) : undefined);
  const is = (key, state, mode) => {
    const current = value(resolvePath(key.spec.path, mode));
    return current === undefined ? undefined : key.stateFor(current) === state;
  };
  const active = (type) => amp.profiles.find((p) => p.Type === type && (shown ? amp.profileActive(p) : Boolean(p.Active)))?.ID;
  const output = value(["General", "Output Mode"]);
  return {
    output: isOutput(output) ? output : undefined, // not read yet: no mode is in use
    input: value(["General", "Input Mode"]),
    led: is(ledKey, 0),
    outputs: Object.fromEntries(
      OUTPUTS.map((mode) => [mode, { profileId: active(mode) === undefined ? null : String(active(mode)), level: amp.volume[mode], loudness: is(loudnessKey, 1, mode), crossfeed: is(crossfeedKey, 1, mode) }]),
    ),
  };
}

/** Keeps what there is to go back to, in both places the plugin keeps things; a failure to write is no reason to stop. */
const remember = (home) => store.set("home", home).catch((err) => log.warn(`state.json: ${err.message}`));

/**
 * For a second write to the same group. Firmware that resets what a write leaves out is sent
 * the whole group each time, as it was read, so the group has to be read again in between or
 * the second write takes back the first.
 */
const reread = (cfg) => (caps.partialUpdates === false ? amp.readConfig() : cfg);

// ---- Set volume key ----------------------------------------------------------

class SetVolumeKey extends DeckKey {
  constructor() {
    super(UUID.setVolume, ["imgs/actions/set-volume/key-glyph@2x.png"]);
  }

  paint(action, settings) {
    const target = parseTarget(settings.target);
    // Only until the user gives the key a title of its own in the app.
    send(action.setTitle(lifted(target === null ? "Pick level" : levelTitle(target))));
  }

  async onKeyDown(ev) {
    const s = ev.payload.settings ?? {};
    await attempt(ev.action, "Set volume", async () => {
      const target = parseTarget(s.target);
      if (target === null) throw new Error(`"${s.target ?? ""}" is not a level between -127.5 and 0 dB`);
      await amp.operate(async () => {
        if (!isOutput(s.mode)) await amp.readConfig(FRESH_MS); // "active output" has to be the live one, not the last one seen
        // Ceiling is 0 dB on purpose: this key never pushes the amp into high gain.
        await amp.moveVolume(isOutput(s.mode) ? s.mode : amp.activeOutput, target, LOW_GAIN_MAX_DB);
      });
    });
  }
}

// ---- Modes Page key ----------------------------------------------------------

/**
 * Modes: switches the deck to the Modes page, a profile that comes with the plugin for Mode
 * keys (modes-page.js). On that page the same action, set to go back, returns to the profile
 * that was showing before. It is a page rather than a Stream Deck folder because the app draws
 * a folder's key itself: this key is the plugin's, with every Look option.
 *
 * Its title is a setting of ours, as for Mode keys: "Modes" or "Back" until the user types
 * another, none once the field is cleared. With a title the symbol is smaller and higher.
 */
class PageKey extends DeckKey {
  constructor() {
    super(UUID.page);
  }

  static kind = (settings) => (settings.to === "back" ? "back" : "modes");

  /** A key that has never had a title of its own gets the word for what it does. */
  static defaultTitle = (settings) => (PageKey.kind(settings) === "back" ? "Back" : "Modes");

  /**
   * The title the key should have: the user's, or the word for what it does. A key turned from
   * Modes into Back (or the other way) loses the word that no longer fits.
   */
  static titleOf(settings) {
    const title = String(settings.title ?? PageKey.defaultTitle(settings)).trim();
    const other = PageKey.defaultTitle({ to: PageKey.kind(settings) === "back" ? "modes" : "back" });
    return title === other ? PageKey.defaultTitle(settings) : title;
  }

  /** The title as it goes on the key: ten letters to a line. */
  static title = (settings) => wrapTitle(PageKey.titleOf(settings), 10);

  images(settings) {
    const lines = PageKey.title(settings).split("\n").filter(Boolean).length;
    const file = `imgs/actions/page/${PageKey.kind(settings)}${["", "-titled"][lines] ?? "-titled2"}`;
    return [{ glyph: inPlugin(`${file}-glyph@2x.png`), tile: inPlugin(`${file}@2x.png`) }];
  }

  paint(action, settings) {
    send(action.setTitle(lifted(PageKey.title(settings))));
  }

  /** The title is a setting, so the panel shows it and clearing it means no title. */
  #keepTitle(ev) {
    const settings = ev.payload.settings ?? {};
    if (settings.title !== undefined && PageKey.titleOf(settings) === String(settings.title).trim()) return;
    send(ev.action.setSettings({ ...settings, title: PageKey.titleOf(settings) }));
  }

  onWillAppear(ev) {
    super.onWillAppear(ev);
    if (ev.action.isKey() && !ev.action.isInMultiAction()) this.#keepTitle(ev);
  }

  onDidReceiveSettings(ev) {
    super.onDidReceiveSettings(ev);
    if (ev.action.isKey() && !ev.action.isInMultiAction()) this.#keepTitle(ev);
  }

  async onKeyDown(ev) {
    const back = PageKey.kind(ev.payload.settings ?? {}) === "back";
    const device = ev.action.device.id;
    try {
      // With no profile named, Stream Deck goes back to the one that was showing before.
      await (back ? streamDeck.profiles.switchToProfile(device) : streamDeck.profiles.switchToProfile(device, MODES_PROFILE));
    } catch (err) {
      log.error(`${back ? "Back" : "Modes page"}: ${err?.message ?? err}`);
      send(ev.action.showAlert());
    }
  }
}

// ---- Send JSON key -----------------------------------------------------------

class SendJsonKey extends DeckKey {
  constructor() {
    super(UUID.sendJson, ["imgs/actions/send-json/key-glyph@2x.png"]);
  }

  async onKeyDown(ev) {
    const raw = (ev.payload.settings?.json ?? "").trim() || '{"Action":"Describe"}';
    const note = (content) => writeFile(LAST_RESPONSE_FILE, JSON.stringify(content, null, 2));
    await attempt(ev.action, "Send JSON", async () => {
      let command;
      try {
        command = JSON.parse(raw);
        if (command === null || typeof command !== "object" || Array.isArray(command)) throw new Error("a command is an object: {\"Action\": …}");
      } catch (err) {
        await note({ error: `Invalid JSON: ${err.message}`, command: raw });
        throw err;
      }
      command.Product ??= PRODUCT;
      try {
        await amp.operate(async () => {
          await note({ command, response: await device.send(command) });
        });
      } catch (err) {
        await note({ command, error: err?.message ?? String(err), response: err?.extra ?? null });
        throw err;
      }
      if (!/^(describe|getvolume|listprofiles)$/i.test(command.Action ?? "")) amp.refresh(0).catch(() => {});
    });
  }
}

// ---- Self-test: how this firmware wants settings written ------------------------

// null = not known yet. The test needs the amp, so it runs with the first reading that
// succeeds, and again when the firmware is not the one it was made with.
let tested = null; // { firmware }
let testing = false;

/** Takes over what the self-test of an earlier run found, if it still counts. */
function recallCapabilities() {
  const saved = store.get("capabilities");
  if (!saved?.caps) return; // first run
  const allFailed = Array.isArray(saved.steps) && saved.steps.length > 0 && saved.steps.every((s) => !s.ok);
  if (saved.schema !== CAPABILITIES_SCHEMA || allFailed) {
    log.info("capabilities: the remembered self-test is from an older plugin version or failed outright; testing again");
    return;
  }
  caps = { ...caps, ...saved.caps };
  tested = { firmware: saved.firmware ?? null };
  log.info(`capabilities (remembered from ${saved.testedAt}): ${JSON.stringify(caps)}`);
}

/** Until 1.8 the self-test's result had a file of its own; one that is still there is taken over. */
async function adoptCapabilitiesFile() {
  if (store.get("capabilities")) return;
  try {
    const { schema, firmware = null, testedAt, steps, caps: found } = JSON.parse(await readFile(inPlugin("capabilities.json"), "utf8"));
    if (found) await store.set("capabilities", { testedAt, firmware, steps, caps: found, schema });
  } catch {
    // no such file, which is how it should be
  }
}

async function selfTest() {
  try {
    const results = await amp.exclusive(() => runSelfTest(device, { log, muteOffset: MUTE_OFFSET_DB }));
    delete results.configuration;
    results.schema = CAPABILITIES_SCHEMA;
    caps = { ...caps, ...results.caps };
    tested = { firmware: results.firmware };
    log.info(`capabilities (self-test, firmware ${results.firmware ?? "unknown"}): ${JSON.stringify(caps)}`);
    await store.set("capabilities", results).catch((err) => log.warn(`state.json: ${err.message}`));
    amp.refreshSoon(0);
  } catch (err) {
    log.warn(`self-test could not finish (${err?.message ?? err}); using ${JSON.stringify(caps)}`);
    tested ??= { firmware: amp.firmware }; // not again in this session
  } finally {
    testing = false;
  }
}

amp.on("config", () => {
  if (testing || process.env.ELEMENT_IV_NO_CONNECT === "1") return;
  if (tested && (!tested.firmware || !amp.firmware || tested.firmware === amp.firmware)) return;
  log.info(tested ? `firmware changed from ${tested.firmware} to ${amp.firmware}; testing again how it takes settings` : "first contact: testing how this firmware takes settings");
  testing = true;
  setTimeout(selfTest, 1000); // once the readings that are on their way have reached the deck
});

// ---- UAC mode ------------------------------------------------------------------

// Firmware 2.4.0 added a "UAC Mode" of Auto (and left the device on it after the update).
// The serial port only exists in UAC2, so a device that comes up as UAC1 is unreachable for
// the plugin and for Core. With the "Keep in UAC2" option on, the plugin writes UAC2 to the
// device whenever a Describe shows Auto; it tries once per connection, so a device that
// refuses is not hammered every few seconds.
const uac = { pin: false, tried: undefined };

amp.on("config", (cfg) => {
  if (!uac.pin) return;
  const mode = cfg?.General?.["UAC Mode"];
  if (!mode || mode.Current !== "Auto" || !Array.isArray(mode.Elements) || !mode.Elements.includes("UAC2")) return;
  if (uac.tried === device.connections) return;
  uac.tried = device.connections;
  log.info(`UAC mode is Auto; setting UAC2 (options: ${mode.Elements.join(", ")})`);
  amp
    .exclusive(async () => {
      await device.applySettings({ General: { "UAC Mode": "UAC2" } }, "update");
      const now = currentValue(await amp.readConfig(), ["General", "UAC Mode"]);
      if (now === "UAC2") log.info("UAC mode pinned to UAC2");
      else log.warn(`UAC mode still "${now}" after writing UAC2`);
    })
    .catch((err) => log.warn(`UAC mode: ${err?.message ?? err}`));
});

// ---- Property inspector data sources ---------------------------------------

async function panelItems(event) {
  if (event === "getPorts") {
    const ports = await device.listPorts();
    return [
      { label: "Auto-detect (recommended)", value: "auto" },
      ...ports.map((p) => ({ label: `${p.path} — ${p.friendlyName || p.manufacturer || "unknown device"}${p.likely ? "  ✓ Element IV" : ""}`, value: p.path })),
    ];
  }
  const profiles = await amp.exclusive(() => amp.readProfiles());
  const items = profiles.map((p) => ({ label: `${p.Name} (${p.Type === "RCA" ? "speakers" : "headphones"})${p.Active ? " • active" : ""}`, value: String(p.ID) }));
  if (event === "getModeProfiles") return [{ label: "Leave as it is", value: "keep" }, ...items];
  return items.length ? items : [{ label: "No profiles saved on the device yet", value: "", disabled: true }];
}

streamDeck.ui.onSendToPlugin(async (ev) => {
  const event = ev.payload?.event;
  if (!["getPorts", "getProfiles", "getModeProfiles"].includes(event)) return;
  let items;
  try {
    items = await panelItems(event);
  } catch (err) {
    items = [{ label: `Error: ${err?.message ?? err}`, value: "", disabled: true }];
  }
  await streamDeck.ui.sendToPropertyInspector({ event, items });
});

// ---- Global settings ---------------------------------------------------------

// The app keeps one object of settings for the whole plugin. The settings panels write the
// user's choices into it, and the plugin its own entries: what the framing probe found, and
// `state`, its memory (see store.js). Whoever writes replaces all of it.
let globalSettings = {};
let globalsKnown = false; // so nothing is written before it has been read
let connection = null; // the choices last put into effect, to tell them from a change of our own entries

function saveGlobal(entries) {
  if (!globalsKnown) return;
  globalSettings = { ...globalSettings, ...entries };
  send(streamDeck.settings.setGlobalSettings(globalSettings));
}
store.onChange = () => saveGlobal({ state: store.snapshot });

function applyGlobalSettings(gs = {}) {
  globalSettings = gs;
  globalsKnown = true;
  const memory = store.meet(gs.state);
  if (memory === "theirs") recallCapabilities(); // the plugin folder is new: the app's copy is all there is
  if (memory === "ours") saveGlobal({ state: store.snapshot }); // nothing there yet, or a panel wrote back an older one
  const poll = Number(gs.pollSeconds) || 0;
  const hold = gs.holdPort === true || poll > 0;
  const choices = JSON.stringify([gs.port, hold, poll, gs.baudRate, gs.terminator, gs.commId, gs.pinUac2 === true, gs.verboseLog === true]);
  if (choices === connection) return;
  connection = choices;
  const portWas = device.config.port;
  recorder.verbose = gs.verboseLog === true;
  log.setLevel(recorder.verbose ? "debug" : "info");
  device.configure({
    port: typeof gs.port === "string" && gs.port ? gs.port : "auto",
    idleCloseMs: hold ? 0 : DEFAULT_IDLE_CLOSE_MS,
    baudRate: gs.baudRate,
    terminator: gs.terminator,
    commId: gs.commId,
  });
  const pinWas = uac.pin;
  uac.pin = gs.pinUac2 === true;
  if (uac.pin && !pinWas) {
    uac.tried = undefined; // just switched on: act on the next Describe
    amp.exclusive(() => amp.readConfig()).catch(() => {});
  }
  amp.sync(poll);
  if (device.config.port !== portWas) amp.refreshSoon(0);
  log.info(
    `Element IV settings: port=${device.config.port} holdPort=${hold} poll=${poll}s baud=${device.config.baudRate} terminator=${JSON.stringify(device.config.terminator)} commId=${device.config.commId} pinUac2=${uac.pin} detailedLog=${recorder.verbose}`,
  );
}

// The probe runs once when the device never answers: it tries the common framings
// and speeds, and the working combination is saved so the next launch skips it.
device.on("probe", (ev) => {
  volumeDial.status(ev.state === "start" ? "Probing…" : null);
  if (ev.state !== "found") return;
  saveGlobal({ baudRate: ev.baudRate, terminator: ev.terminator, commId: ev.commId });
  log.info(`${globalsKnown ? "Saved" : "Could not save"} working settings: ${ev.baudRate} baud, terminator ${JSON.stringify(ev.terminator)}, CommID ${ev.commId ? "on" : "off"}`);
});

// ---- Boot --------------------------------------------------------------------

const volumeDial = new VolumeDial();
const profileKey = new ProfileKey();
const modeKey = new ModeKey();
const allKeys = [...settingKeys, profileKey, modeKey, new SetVolumeKey(), new SendJsonKey(), new PageKey()];
for (const a of [volumeDial, ...allKeys]) streamDeck.actions.registerAction(a);

amp.wanted = () => ({
  any: [volumeDial, ...settingKeys, profileKey, modeKey].some((a) => onDeck(a).length > 0),
  volumes: [...new Set([...volumeDial.modesInUse(), ...(modeKey.usesLevel ? [amp.activeOutput] : [])])],
  profiles: onDeck(profileKey).length > 0 || modeKey.usesProfiles,
});

device.on("connected", (p) => log.info(`Connected to Element IV on ${p}`));

if (process.env.ELEMENT_IV_NO_CONNECT !== "1") {
  // Nothing goes to the amp before the port settings are known (or the app fails to give them).
  let begin;
  amp.exclusive(() => new Promise((resolve) => (begin = resolve)));
  await adoptCapabilitiesFile();
  recallCapabilities();
  await streamDeck.connect();
  setTimeout(() => begin(), 3000);
  applyGlobalSettings(await streamDeck.settings.getGlobalSettings());
  begin();
  streamDeck.settings.onDidReceiveGlobalSettings((ev) => applyGlobalSettings(ev.settings));
  streamDeck.system.onSystemDidWakeUp(() => amp.wakeUp().catch((err) => log.warn(`after wake-up: ${err?.message ?? err}`)));
  // A background changed in the Stream Deck app shows up by itself within a few seconds.
  setInterval(() => [volumeDial, ...allKeys].forEach((a) => a.followApp()), 4000);
  // From here on a mistake in one handler must not take every key down. (Not any earlier: a
  // plugin that cannot even start has to fail visibly.)
  process.on("unhandledRejection", (err) => log.error(`unhandled: ${err?.stack ?? err}`));
  log.info("Element IV plugin ready");
}

export { amp, applyGlobalSettings, device, uac };
