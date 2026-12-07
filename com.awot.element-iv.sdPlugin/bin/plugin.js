// Stream Deck plugin for the JDS Labs Element IV.
//
// Actions:
//   volume      (dial)  rotate = volume up/down, press or tap = resync display
//   output      (key)   headphones ↔ speakers (RCA)
//   input       (key)   USB ↔ optical (S/PDIF)
//   mute        (key)   mute / unmute the active output (Output Offset, not saved to flash)
//   loudness    (key)   loudness on/off for the active output
//   crossfeed   (key)   crossfeed on/off for the active output
//   dac-filter  (key)   cycles the DAC reconstruction filter
//   led         (key)   front LED on/off
//   profile     (key)   activate an EQ profile stored on the device
//   set-volume  (key)   jump to an absolute volume in safe ≤10 dB steps
//   send-json   (key)   send any JSON command from the protocol doc

import streamDeck, { SingletonAction } from "@elgato/streamdeck";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_IDLE_CLOSE_MS,
  ElementIV,
  LOW_GAIN_MAX_DB,
  MAX_VOLUME_DB,
  MIN_VOLUME_DB,
  PRODUCT,
  normalizeMode,
} from "./device.js";
import { ACTIVE, buildPatch, currentValue, outputModeOf, resolvePath } from "./settings.js";
import { runSelfTest } from "./selftest.js";
import { backgroundFor } from "./strip-background.js";
import { followsApp, keyImageFor } from "./key-image.js";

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
  setVolume: `${PLUGIN_UUID}.set-volume`,
  sendJson: `${PLUGIN_UUID}.send-json`,
};

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAST_RESPONSE_FILE = path.join(PLUGIN_DIR, "last-response.json");
const CAPABILITIES_FILE = path.join(PLUGIN_DIR, "capabilities.json");
const MUTE_OFFSET_DB = -127.5;
// Bump when the protocol layer changes in a way that could change the self-test's answers;
// a cached capabilities.json from an older schema is re-tested instead of trusted.
const CAPABILITIES_SCHEMA = 2;

streamDeck.logger.setLevel("debug");
const log = streamDeck.logger;
const device = new ElementIV({ logger: log });

// ---- Shared state ------------------------------------------------------------

const state = {
  volume: { Headphone: null, RCA: null },
  profiles: [],
  profilesAt: 0,
  profilesInFlight: null,
  cfg: null, // last Describe → Configuration
  cfgAt: 0,
  cfgInFlight: null,
  outputMode: null, // "Headphone" | "RCA" from the last Describe
  preMuteOffset: { Headphone: 0, RCA: 0 },
  caps: { partialUpdates: true, valueForm: "bare", audition: true }, // refined by the self-test
};

// Volume bar: green → amber → red → dark red as you approach high gain.
const BAR_FILL = "0:#2e9e5b,0.55:#e0b23a,0.82:#d9462b,1:#7a1d12";
const BAR_BG = "#2b2b2b";
const BAR_FLOOR_DB = -80; // bottom of the bar; below this is effectively silent

function pctFor(vol) {
  const pct = ((vol - BAR_FLOOR_DB) / (MAX_VOLUME_DB - BAR_FLOOR_DB)) * 100;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function fmtVol(vol) {
  if (vol == null || !Number.isFinite(vol)) return "—";
  return `${vol > 0 ? "+" : ""}${vol.toFixed(1)} dB`;
}

// Key labels are bottom-aligned by the manifest. A trailing blank line lifts them one line
// (about 12 px at the keys' 10 pt) so they sit inside the tile rather than on its lower rim.
const TITLE_LIFT = "\n";
const lifted = (title) => (title ? title + TITLE_LIFT : title);

function modeLabel(mode) {
  return mode === "RCA" ? "Speakers" : "Headphones";
}

function shortError(err) {
  switch (err?.code) {
    case "PORT_BUSY":
      return "Port busy";
    case "NOT_FOUND":
    case "PORT_NOT_FOUND":
      return "No device";
    case "TIMEOUT":
      return "No reply";
    case "NO_SERIALPORT":
      return "npm install";
    case "REJECTED":
      return "Rejected";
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

async function refreshProfiles(force = false) {
  if (!force && Date.now() - state.profilesAt < 20_000) return state.profiles;
  if (state.profilesInFlight) return state.profilesInFlight;
  state.profilesInFlight = device
    .listProfiles()
    .then((profiles) => {
      state.profiles = profiles;
      state.profilesAt = Date.now();
      return profiles;
    })
    .finally(() => {
      state.profilesInFlight = null;
    });
  return state.profilesInFlight;
}

/** Describe, cached for a few seconds. Also tracks the active output. */
async function getConfig(force = false) {
  if (!force && state.cfg && Date.now() - state.cfgAt < 8_000) return state.cfg;
  if (state.cfgInFlight) return state.cfgInFlight;
  state.cfgInFlight = device
    .describe()
    .then((res) => {
      const cfg = res?.Configuration;
      if (!cfg || typeof cfg !== "object") throw new Error("Describe returned no Configuration");
      state.cfg = cfg;
      state.cfgAt = Date.now();
      const mode = outputModeOf(cfg);
      if (mode && mode !== state.outputMode) {
        state.outputMode = mode;
        volumeDial.onOutputChanged().catch(() => {});
      }
      pinUac2(cfg).catch((err) => log.warn(`UAC mode: ${err?.message ?? err}`));
      return cfg;
    })
    .finally(() => {
      state.cfgInFlight = null;
    });
  return state.cfgInFlight;
}

function activeOutput() {
  return state.outputMode ?? "Headphone";
}

// Firmware 2.4.0 added a "UAC Mode" of Auto (and left the device on it after the update).
// The serial port only exists in UAC2, so a device that comes up as UAC1 is unreachable for
// the plugin and for Core. With the "Keep in UAC2" option on, the plugin writes UAC2 to the
// device whenever a Describe shows Auto; it tries once per connection, so a device that
// refuses is not hammered every few seconds.
async function pinUac2(cfg) {
  if (!state.pinUac2) return;
  const uac = cfg?.General?.["UAC Mode"];
  if (!uac || uac.Current !== "Auto" || !Array.isArray(uac.Elements) || !uac.Elements.includes("UAC2")) return;
  if (state.uacPinTried === device.connections) return;
  state.uacPinTried = device.connections;
  log.info(`UAC mode is Auto; setting UAC2 (options: ${uac.Elements.join(", ")})`);
  await device.applySettings({ General: { "UAC Mode": "UAC2" } }, "update");
  const after = await device.describe();
  const now = after?.Configuration?.General?.["UAC Mode"]?.Current;
  if (now === "UAC2") log.info("UAC mode pinned to UAC2");
  else log.warn(`UAC mode still "${now}" after writing UAC2`);
}

// ---- Volume dial -------------------------------------------------------------

class VolumeDial extends SingletonAction {
  manifestId = UUID.volume;
  #settings = new Map(); // action id → normalized settings
  #pending = { Headphone: { delta: 0, running: false }, RCA: { delta: 0, running: false } };

  #normalize(raw = {}) {
    const step = parseFloat(raw.step);
    const max = parseFloat(raw.maxVolume);
    return {
      mode: raw.mode === "Headphone" || raw.mode === "RCA" ? raw.mode : "auto",
      step: Number.isFinite(step) && step > 0 ? step : 1,
      maxVolume: Number.isFinite(max) ? Math.min(max, MAX_VOLUME_DB) : LOW_GAIN_MAX_DB,
      background: ["app", "black", "tile", "color", "image"].includes(raw.background) ? raw.background : "app",
      bgColor: typeof raw.bgColor === "string" ? raw.bgColor : "",
      bgImage: typeof raw.bgImage === "string" ? raw.bgImage : "",
      raw,
    };
  }

  #bg = new Map(); // action id → { value, at } last background sent to the strip

  /** The strip segment's background for these settings; falls back to black and alerts if a picture can't be loaded. */
  async #background(action, s) {
    const ctx = { pluginDir: PLUGIN_DIR, actionUuid: UUID.volume, column: action.coordinates?.column ?? 0, deviceId: action.device?.id, settings: s.raw };
    let value;
    try {
      value = await backgroundFor(s, ctx);
    } catch (err) {
      log.error(`Volume dial background: ${err?.message ?? err}`);
      try { await action.showAlert(); } catch {}
      value = await backgroundFor({ background: "black" });
    }
    this.#bg.set(action.id, { value, at: Date.now() });
    return value;
  }

  /** For "Stream Deck app background": re-read the app's files now and then, and return the new value only if it changed. */
  async #backgroundIfChanged(action, s) {
    const last = this.#bg.get(action.id);
    if (s.background !== "app" || (last && Date.now() - last.at < 3000)) return undefined;
    const before = last?.value;
    const value = await this.#background(action, s);
    return value === before ? undefined : value;
  }

  /** "auto" follows whichever output is active on the device. */
  #modeOf(s) {
    return s.mode === "auto" ? activeOutput() : s.mode;
  }

  modesInUse() {
    return [...new Set([...this.#settings.values()].map((s) => this.#modeOf(s)))];
  }

  /** Shows a short status text on every Volume dial (e.g. while probing the port). */
  async renderStatus(text) {
    for (const action of this.actions) {
      if (!action.isDial()) continue;
      try {
        await action.setFeedback({ value: text });
      } catch (e) {
        log.warn(`Volume dial status render failed: ${e?.message ?? e}`);
      }
    }
  }

  async render(mode, err = null) {
    const vol = state.volume[mode];
    for (const action of this.actions) {
      if (!action.isDial()) continue;
      const s = this.#settings.get(action.id);
      if (!s || this.#modeOf(s) !== mode) continue;
      try {
        const bg = await this.#backgroundIfChanged(action, s);
        const extra = bg === undefined ? {} : { bg };
        if (err) {
          await action.setFeedback({ ...extra, value: shortError(err), indicator: { value: 0 } });
          await action.showAlert();
        } else {
          await action.setFeedback({ ...extra, value: fmtVol(vol), indicator: { value: vol == null ? 0 : pctFor(vol) } });
        }
      } catch (e) {
        log.warn(`Volume dial render failed: ${e?.message ?? e}`);
      }
    }
  }

  async refresh(mode) {
    try {
      state.volume[mode] = await device.getVolume(mode);
      await this.render(mode);
    } catch (err) {
      log.error(`GetVolume (${mode}) failed: ${err?.message ?? err}`);
      await this.render(mode, err);
    }
  }

  /** Called when the device's active output changed: re-title "auto" dials and re-read their volume. */
  async onOutputChanged() {
    for (const action of this.actions) {
      if (!action.isDial()) continue;
      const s = this.#settings.get(action.id);
      if (!s || s.mode !== "auto") continue;
      await this.#prime(action, s);
    }
    if (this.modesInUse().includes(activeOutput())) await this.refresh(activeOutput());
  }

  async #prime(action, s) {
    const mode = this.#modeOf(s);
    // The strip (layouts/volume.json): which output, the level, and the bar, all centred; no icon.
    await action.setFeedback({
      bg: await this.#background(action, s),
      label: modeLabel(mode),
      value: fmtVol(state.volume[mode]),
      indicator: { value: state.volume[mode] == null ? 0 : pctFor(state.volume[mode]), bar_bg_c: BAR_BG, bar_fill_c: BAR_FILL },
    });
  }

  async #appear(ev) {
    if (!ev.action.isDial()) return;
    const s = this.#normalize(ev.payload.settings);
    this.#settings.set(ev.action.id, s);
    if (s.mode === "auto" && !state.outputMode) {
      try {
        await getConfig();
      } catch (err) {
        log.warn(`Describe for the Volume dial failed: ${err?.message ?? err}`);
      }
    }
    await this.#prime(ev.action, s);
    await this.refresh(this.#modeOf(s));
  }

  async onWillAppear(ev) {
    await this.#appear(ev);
  }

  onWillDisappear(ev) {
    this.#settings.delete(ev.action.id);
    this.#bg.delete(ev.action.id);
  }

  async onDidReceiveSettings(ev) {
    await this.#appear(ev);
  }

  async onDialRotate(ev) {
    const s = this.#normalize(ev.payload.settings);
    this.#settings.set(ev.action.id, s);
    const mode = this.#modeOf(s);
    const bucket = this.#pending[mode];
    bucket.delta += ev.payload.ticks * s.step;
    if (!bucket.running) await this.#flush(mode, s.maxVolume);
  }

  async onDialDown(ev) {
    await this.refresh(this.#modeOf(this.#normalize(ev.payload.settings)));
  }

  async onTouchTap(ev) {
    await this.refresh(this.#modeOf(this.#normalize(ev.payload.settings)));
  }

  /** Sends accumulated ticks as UpdateVolume deltas, coalescing turns that arrive mid-command. */
  async #flush(mode, ceiling) {
    const bucket = this.#pending[mode];
    bucket.running = true;
    try {
      // Need a known starting point to enforce the ceiling.
      if (state.volume[mode] == null) state.volume[mode] = await device.getVolume(mode);
      while (Math.abs(bucket.delta) >= 0.5) {
        let d = Math.max(-10, Math.min(10, Math.trunc(bucket.delta * 2) / 2));
        const current = state.volume[mode];
        if (d > 0 && current + d > ceiling) d = Math.max(0, Math.floor((ceiling - current) * 2) / 2);
        if (d === 0) {
          bucket.delta = 0; // at the ceiling: drop the rest of this turn
          await this.render(mode);
          break;
        }
        bucket.delta -= d;
        state.volume[mode] = await device.updateVolume(mode, d);
        await this.render(mode);
      }
    } catch (err) {
      bucket.delta = 0;
      log.error(`UpdateVolume (${mode}) failed: ${err?.message ?? err}`);
      await this.render(mode, err);
    } finally {
      bucket.running = false;
    }
  }
}

// ---- Key looks (background / own pictures) ------------------------------------

/**
 * Applies the user's choice of key look to an action: the plugin's own tiles (default),
 * or the symbol on black / the Stream Deck app's key background / a colour / a picture,
 * or the user's own picture per state. One image per state is sent with setImage, so
 * setState keeps working as before. `glyphs` lists the symbol file for each state.
 */
class KeyLook {
  #applied = new Map(); // action id → { sig, at, images }

  constructor(glyphs) {
    this.glyphs = glyphs.map((g) => (g ? path.join(PLUGIN_DIR, g) : null));
  }

  forget(actionId) {
    this.#applied.delete(actionId);
  }

  async apply(action, settings = {}, { force = false } = {}) {
    if (!action.isKey()) return;
    const sig = JSON.stringify(settings);
    const prev = this.#applied.get(action.id);
    if (!force && prev && prev.sig === sig && !(followsApp(settings) && Date.now() - prev.at > 3000)) return;
    const ctx = { pluginDir: PLUGIN_DIR, actionUuid: action.manifestId, column: action.coordinates?.column ?? 0, row: action.coordinates?.row ?? 0, deviceId: action.device?.id, settings };
    const images = [];
    let failed = false;
    for (let i = 0; i < this.glyphs.length; i++) {
      try {
        images.push(await keyImageFor(settings, i, this.glyphs[i], ctx));
      } catch (err) {
        log.error(`${action.manifestId}: key picture for state ${i}: ${err?.message ?? err}`);
        images.push(null);
        failed = true;
      }
    }
    const changed = !prev || prev.sig !== sig || images.some((img, i) => img !== prev.images[i]);
    if (changed) {
      for (let i = 0; i < images.length; i++) {
        await action.setImage(images[i] ?? undefined, this.glyphs.length > 1 ? { state: i } : undefined);
      }
      if (failed) await action.showAlert().catch(() => {});
    }
    this.#applied.set(action.id, { sig, at: Date.now(), images });
  }
}

// ---- Setting keys (toggle / cycle one device setting) ------------------------

/**
 * One key per device setting. `path` addresses a leaf in the Describe tree (ACTIVE
 * stands for the output that is currently live); pressing the key moves to the next
 * entry of `values`. The key's state and title follow the device, re-read after
 * every change, so it stays right even when the setting is changed in Core or on
 * the knob.
 */
// Keys show nothing on success (the key's own state and the strip already reflect the
// result); only a failure is flagged, with the Stream Deck app's warning overlay.
class SettingKey extends SingletonAction {
  #settings = new Map(); // action id → settings as the app stores them
  #look;

  constructor(spec) {
    super();
    this.manifestId = spec.uuid;
    this.spec = spec;
    this.#look = new KeyLook(spec.glyphs ?? []);
  }

  settingsOf(action) {
    return this.#settings.get(action.id) ?? {};
  }

  resolvedPath() {
    return resolvePath(this.spec.path, activeOutput());
  }

  current(cfg) {
    return currentValue(cfg, this.resolvedPath());
  }

  nextValue(cur) {
    const idx = this.spec.values.findIndex((v) => String(v) === String(cur));
    return this.spec.values[(idx + 1) % this.spec.values.length];
  }

  stateFor(value) {
    const idx = this.spec.values.findIndex((v) => String(v) === String(value));
    return Math.max(0, Math.min(this.spec.stateCount - 1, idx < 0 ? 0 : idx));
  }

  async renderAll() {
    const cfg = state.cfg;
    for (const action of this.actions) {
      if (!action.isKey()) continue;
      try {
        await this.#look.apply(action, this.settingsOf(action));
        if (!cfg) {
          await action.setTitle("");
          continue;
        }
        const cur = this.current(cfg);
        await action.setState(this.stateFor(cur));
        if (this.spec.titleFor) await action.setTitle(lifted(this.spec.titleFor(cur, activeOutput())));
      } catch (e) {
        log.warn(`${this.spec.name} render failed: ${e?.message ?? e}`);
      }
    }
  }

  async onWillAppear(ev) {
    this.#settings.set(ev.action.id, ev.payload.settings ?? {});
    try {
      await getConfig();
    } catch (err) {
      log.warn(`Describe for ${this.spec.name} failed: ${err?.message ?? err}`);
    }
    await this.renderAll();
  }

  onWillDisappear(ev) {
    this.#settings.delete(ev.action.id);
    this.#look.forget(ev.action.id);
  }

  async onDidReceiveSettings(ev) {
    this.#settings.set(ev.action.id, ev.payload.settings ?? {});
    await this.#look.apply(ev.action, ev.payload.settings ?? {}, { force: true });
    await this.renderAll();
  }

  method() {
    if (this.spec.method === "audition" && state.caps.audition === false) return "update";
    return this.spec.method ?? "update";
  }

  /** Runs after the next value is known and before it is written. Subclasses may throw to abort. */
  async beforeApply() {}

  async onKeyDown(ev) {
    try {
      const cfg = await getConfig(true);
      const p = this.resolvedPath();
      const cur = currentValue(cfg, p);
      if (cur === undefined) throw new Error(`setting ${p.join(" → ")} not found in Describe`);
      const next = this.nextValue(cur, cfg);
      await this.beforeApply(cur, next, ev.payload.settings ?? {});
      const patch = buildPatch(cfg, p, next, state.caps);
      log.info(`${this.spec.name}: ${p.join(" → ")} ${JSON.stringify(cur)} → ${JSON.stringify(next)} via ${this.method()}`);
      await device.applySettings(patch, this.method());
      await getConfig(true);
      await renderAllSettingKeys();
    } catch (err) {
      log.error(`${this.spec.name} failed: ${err?.message ?? err}`);
      await ev.action.showAlert();
    }
  }
}

/**
 * Before making an output live, turns its volume down to a safe level if it is above
 * it. The change happens while that output is still inactive, so nothing is heard at
 * the old level. Defaults: headphones never come on above -40 dB; speakers unchanged.
 */
class OutputKey extends SettingKey {
  static capFor(settings, target) {
    const raw = target === "Headphone" ? settings.hpCap ?? "-40" : settings.rcaCap ?? "none";
    if (raw === "none" || raw === "") return null;
    const cap = parseFloat(raw);
    return Number.isFinite(cap) ? Math.min(cap, MAX_VOLUME_DB) : null;
  }

  async beforeApply(cur, next, settings) {
    if (next !== "Headphone" && next !== "RCA") return;
    const cap = OutputKey.capFor(settings, next);
    if (cap === null) return;
    const vol = await device.getVolume(next);
    if (vol <= cap) return;
    log.info(`Output: ${modeLabel(next)} volume is ${fmtVol(vol)}, lowering to ${fmtVol(cap)} before switching`);
    state.volume[next] = await device.setVolume(next, cap, { ceiling: cap });
    if (state.volume[next] > cap + 0.25) throw new Error(`could not lower ${modeLabel(next)} volume below ${fmtVol(cap)} (still ${fmtVol(state.volume[next])}); not switching`);
    await volumeDial.render(next);
  }
}

/** Mute remembers the offset you had before muting and restores it on unmute. */
class MuteKey extends SettingKey {
  nextValue(cur) {
    const mode = activeOutput();
    const n = Number(cur);
    if (n > MUTE_OFFSET_DB + 0.25) {
      state.preMuteOffset[mode] = Number.isFinite(n) ? n : 0;
      return MUTE_OFFSET_DB;
    }
    return state.preMuteOffset[mode] ?? 0;
  }

  stateFor(value) {
    return Number(value) <= MUTE_OFFSET_DB + 0.25 ? 1 : 0;
  }
}

const settingKeys = [
  new OutputKey({
    uuid: UUID.output,
    name: "Output",
    glyphs: ["imgs/actions/output/headphones-glyph@2x.png", "imgs/actions/output/speakers-glyph@2x.png"],
    path: ["General", "Output Mode"],
    values: ["Headphone", "RCA"],
    stateCount: 2,
    titleFor: () => "", // no label: the picture says which output is live
  }),
  new SettingKey({
    uuid: UUID.input,
    name: "Input",
    glyphs: ["imgs/actions/input/usb-glyph@2x.png", "imgs/actions/input/optical-glyph@2x.png"],
    path: ["General", "Input Mode"],
    values: ["USB", "SPDIF"],
    stateCount: 2,
    titleFor: () => "", // no label: the picture says which input is live
  }),
  new MuteKey({
    uuid: UUID.mute,
    name: "Mute",
    glyphs: ["imgs/actions/mute/unmuted-glyph@2x.png", "imgs/actions/mute/muted-glyph@2x.png"],
    path: ["DSP", ACTIVE, "Output Offset", "Offset"],
    values: [0, MUTE_OFFSET_DB],
    method: "audition",
    stateCount: 2,
    titleFor: (v, mode) => (Number(v) <= MUTE_OFFSET_DB + 0.25 ? "Muted" : mode === "RCA" ? "Speakers" : "Phones"),
  }),
  new SettingKey({
    uuid: UUID.loudness,
    name: "Loudness",
    glyphs: ["imgs/actions/loudness/off-glyph@2x.png", "imgs/actions/loudness/on-glyph@2x.png"],
    path: ["DSP", ACTIVE, "Loudness", "Enabled"],
    values: ["OFF", "ON"],
    stateCount: 2,
    titleFor: () => "Loudness", // one line: the amber tile already says it is on
  }),
  new SettingKey({
    uuid: UUID.crossfeed,
    name: "Crossfeed",
    glyphs: ["imgs/actions/crossfeed/off-glyph@2x.png", "imgs/actions/crossfeed/on-glyph@2x.png"],
    path: ["DSP", ACTIVE, "Crossfeed", "Enabled"],
    values: ["OFF", "ON"],
    stateCount: 2,
    titleFor: () => "Crossfeed",
  }),
  new SettingKey({
    uuid: UUID.dacFilter,
    name: "DAC filter",
    glyphs: ["imgs/actions/dac-filter/fast-glyph@2x.png", "imgs/actions/dac-filter/slow-glyph@2x.png", "imgs/actions/dac-filter/minphase-glyph@2x.png"],
    path: ["DAC", "DAC Filter"],
    values: ["FAST ROLLOFF", "SLOW ROLLOFF", "MIN PHASE"],
    stateCount: 3, // one impulse-response picture per filter
    titleFor: (v) => ({ "FAST ROLLOFF": "Fast", "SLOW ROLLOFF": "Slow", "MIN PHASE": "Min phase" })[v] ?? "Filter",
  }),
  new SettingKey({
    uuid: UUID.led,
    name: "LED",
    glyphs: ["imgs/actions/led/on-glyph@2x.png", "imgs/actions/led/off-glyph@2x.png"],
    path: ["UI", "LED Mode"],
    values: ["ON", "OFF"],
    stateCount: 2,
    titleFor: () => "", // no label: the lit tile says whether it is on
  }),
];

async function renderAllSettingKeys() {
  for (const k of settingKeys) await k.renderAll();
}

// ---- EQ profile key ----------------------------------------------------------

class ProfileKey extends SingletonAction {
  manifestId = UUID.profile;
  #settings = new Map();
  #look = new KeyLook(["imgs/actions/profile/inactive-glyph@2x.png", "imgs/actions/profile/active-glyph@2x.png"]);

  #profileFor(actionId) {
    const s = this.#settings.get(actionId) ?? {};
    const id = s.profileId;
    if (id === undefined || id === null || id === "") return null;
    return state.profiles.find((p) => String(p.ID) === String(id)) ?? null;
  }

  async renderOne(action) {
    if (!action.isKey()) return;
    const s = this.#settings.get(action.id) ?? {};
    const profile = this.#profileFor(action.id);
    try {
      await this.#look.apply(action, s);
      if (profile) {
        await action.setTitle(lifted(wrapTitle(profile.Name)));
        await action.setState(profile.Active ? 1 : 0);
      } else if (s.profileId !== undefined && s.profileId !== "") {
        await action.setTitle(lifted("Profile\nmissing"));
        await action.setState(0);
      } else {
        await action.setTitle(lifted("Pick a\nprofile"));
        await action.setState(0);
      }
    } catch (e) {
      log.warn(`Profile key render failed: ${e?.message ?? e}`);
    }
  }

  async renderAll() {
    for (const action of this.actions) await this.renderOne(action);
  }

  async onWillAppear(ev) {
    this.#settings.set(ev.action.id, ev.payload.settings ?? {});
    await this.renderOne(ev.action);
    try {
      await refreshProfiles();
      await this.renderAll();
    } catch (err) {
      log.error(`ListProfiles failed: ${err?.message ?? err}`);
    }
  }

  onWillDisappear(ev) {
    this.#settings.delete(ev.action.id);
    this.#look.forget(ev.action.id);
  }

  async onDidReceiveSettings(ev) {
    this.#settings.set(ev.action.id, ev.payload.settings ?? {});
    await this.#look.apply(ev.action, ev.payload.settings ?? {}, { force: true });
    await this.renderOne(ev.action);
  }

  async onKeyDown(ev) {
    this.#settings.set(ev.action.id, ev.payload.settings ?? {});
    const id = ev.payload.settings?.profileId;
    if (id === undefined || id === "") {
      await ev.action.showAlert();
      return;
    }
    try {
      await device.activateProfile(id);
      await refreshProfiles(true);
      await this.renderAll();
    } catch (err) {
      log.error(`ActivateProfile ${id} failed: ${err?.message ?? err}`);
      await ev.action.showAlert();
    }
  }
}

// ---- Set volume key ----------------------------------------------------------

class SetVolumeKey extends SingletonAction {
  manifestId = UUID.setVolume;
  #look = new KeyLook(["imgs/actions/set-volume/key-glyph@2x.png"]);

  async onWillAppear(ev) {
    await this.#look.apply(ev.action, ev.payload.settings ?? {});
  }

  onWillDisappear(ev) {
    this.#look.forget(ev.action.id);
  }

  async onDidReceiveSettings(ev) {
    await this.#look.apply(ev.action, ev.payload.settings ?? {}, { force: true });
  }

  async onKeyDown(ev) {
    const s = ev.payload.settings ?? {};
    const mode = s.mode === "Headphone" || s.mode === "RCA" ? s.mode : activeOutput();
    const target = parseFloat(s.target);
    if (!Number.isFinite(target) || target < MIN_VOLUME_DB) {
      log.warn(`Set volume: invalid target "${s.target}"`);
      await ev.action.showAlert();
      return;
    }
    try {
      // Ceiling is 0 dB on purpose: this key never pushes the amp into high gain.
      state.volume[mode] = await device.setVolume(mode, target, { ceiling: LOW_GAIN_MAX_DB });
      await volumeDial.render(mode);
    } catch (err) {
      log.error(`Set volume (${mode} → ${target}) failed: ${err?.message ?? err}`);
      await ev.action.showAlert();
    }
  }
}

// ---- Send JSON key -----------------------------------------------------------

class SendJsonKey extends SingletonAction {
  manifestId = UUID.sendJson;
  #look = new KeyLook(["imgs/actions/send-json/key-glyph@2x.png"]);

  async onWillAppear(ev) {
    await this.#look.apply(ev.action, ev.payload.settings ?? {});
  }

  onWillDisappear(ev) {
    this.#look.forget(ev.action.id);
  }

  async onDidReceiveSettings(ev) {
    await this.#look.apply(ev.action, ev.payload.settings ?? {}, { force: true });
  }

  async onKeyDown(ev) {
    const raw = (ev.payload.settings?.json ?? "").trim() || '{"Action":"Describe"}';
    let command;
    try {
      command = JSON.parse(raw);
    } catch (err) {
      log.error(`Send JSON: the command is not valid JSON: ${err.message}`);
      await writeFile(LAST_RESPONSE_FILE, JSON.stringify({ error: `Invalid JSON: ${err.message}`, command: raw }, null, 2));
      await ev.action.showAlert();
      return;
    }
    if (!command.Product) command.Product = PRODUCT;
    try {
      const res = await device.send(command);
      await writeFile(LAST_RESPONSE_FILE, JSON.stringify({ command, response: res }, null, 2));
      if (/^(update|audition|ActivateProfile)$/i.test(command.Action ?? "")) {
        await getConfig(true).catch(() => {});
        await renderAllSettingKeys();
      }
    } catch (err) {
      log.error(`Send JSON failed: ${err?.message ?? err}`);
      await writeFile(LAST_RESPONSE_FILE, JSON.stringify({ command, error: err?.message ?? String(err), response: err?.extra ?? null }, null, 2));
      await ev.action.showAlert();
    }
  }
}

async function loadOrRunSelfTest() {
  try {
    const saved = JSON.parse(await readFile(CAPABILITIES_FILE, "utf8"));
    const allFailed = Array.isArray(saved?.steps) && saved.steps.length > 0 && saved.steps.every((s) => !s.ok);
    if (saved?.caps && saved.schema === CAPABILITIES_SCHEMA && !allFailed) {
      state.caps = { ...state.caps, ...saved.caps };
      log.info(`capabilities (cached ${saved.testedAt}): ${JSON.stringify(state.caps)}`);
      return;
    }
    if (saved?.caps) log.info("capabilities: cached self-test is from an older plugin version or failed outright; testing again");
  } catch {}
  try {
    const results = await runSelfTest(device, { log, muteOffset: MUTE_OFFSET_DB });
    results.schema = CAPABILITIES_SCHEMA;
    state.caps = { ...state.caps, ...results.caps };
    if (results.configuration) {
      state.cfg = results.configuration;
      state.cfgAt = Date.now();
      state.outputMode = outputModeOf(state.cfg) ?? state.outputMode;
    }
    delete results.configuration;
    await writeFile(CAPABILITIES_FILE, JSON.stringify(results, null, 2));
    log.info(`capabilities (self-test): ${JSON.stringify(state.caps)}`);
    await renderAllSettingKeys();
  } catch (err) {
    log.warn(`self-test could not run (${err?.message ?? err}); using defaults ${JSON.stringify(state.caps)} until next launch`);
  }
}

// ---- Property inspector data sources ---------------------------------------

streamDeck.ui.onSendToPlugin(async (ev) => {
  const event = ev.payload?.event;
  if (event !== "getPorts" && event !== "getProfiles") return;
  let items;
  try {
    if (event === "getPorts") {
      const ports = await device.listPorts();
      items = [
        { label: "Auto-detect (recommended)", value: "auto" },
        ...ports.map((p) => ({
          label: `${p.path} — ${p.friendlyName || p.manufacturer || "unknown device"}${p.likely ? "  ✓ Element IV" : ""}`,
          value: p.path,
        })),
      ];
    } else {
      const profiles = await refreshProfiles(true);
      items = profiles.length
        ? profiles.map((p) => ({ label: `${p.Name} (${p.Type})${p.Active ? " • active" : ""}`, value: String(p.ID) }))
        : [{ label: "No profiles saved on the device yet", value: "", disabled: true }];
      await profileKey.renderAll();
    }
  } catch (err) {
    items = [{ label: `Error: ${err?.message ?? err}`, value: "", disabled: true }];
  }
  await streamDeck.ui.sendToPropertyInspector({ event, items });
});

// ---- Global settings & polling ----------------------------------------------

let pollTimer = null;

let lastGlobalSettings = {};

function applyGlobalSettings(gs = {}) {
  lastGlobalSettings = gs;
  const poll = Number(gs.pollSeconds) || 0;
  const hold = gs.holdPort === true || poll > 0;
  const pinWas = state.pinUac2;
  state.pinUac2 = gs.pinUac2 === true;
  if (state.pinUac2 && !pinWas) {
    state.uacPinTried = undefined; // just switched on: act on the next Describe
    getConfig(true).catch(() => {});
  }
  device.configure({
    port: typeof gs.port === "string" && gs.port ? gs.port : "auto",
    idleCloseMs: hold ? 0 : DEFAULT_IDLE_CLOSE_MS,
    baudRate: gs.baudRate,
    terminator: gs.terminator,
    commId: gs.commId,
  });
  clearInterval(pollTimer);
  pollTimer = null;
  if (poll > 0) {
    pollTimer = setInterval(async () => {
      try {
        await getConfig(true);
        await renderAllSettingKeys();
      } catch {}
      for (const mode of volumeDial.modesInUse()) volumeDial.refresh(mode);
    }, poll * 1000);
  }
  log.info(
    `Element IV settings: port=${device.config.port} holdPort=${hold} poll=${poll}s baud=${device.config.baudRate} terminator=${JSON.stringify(device.config.terminator)} commId=${device.config.commId} pinUac2=${state.pinUac2}`,
  );
}

// The probe runs once when the device never answers: it tries the common framings
// and speeds, and the working combination is saved so the next launch skips it.
device.on("probe", async (ev) => {
  if (ev.state === "start") {
    await volumeDial.renderStatus("Probing…");
  } else if (ev.state === "found") {
    lastGlobalSettings = { ...lastGlobalSettings, baudRate: ev.baudRate, terminator: ev.terminator, commId: ev.commId };
    try {
      await streamDeck.settings.setGlobalSettings(lastGlobalSettings);
      log.info(`Saved working settings: ${ev.baudRate} baud, terminator ${JSON.stringify(ev.terminator)}, CommID ${ev.commId ? "on" : "off"}`);
    } catch (err) {
      log.warn(`Could not save probe result: ${err?.message ?? err}`);
    }
  }
});

// ---- Boot --------------------------------------------------------------------

const volumeDial = new VolumeDial();
const profileKey = new ProfileKey();
streamDeck.actions.registerAction(volumeDial);
streamDeck.actions.registerAction(profileKey);
streamDeck.actions.registerAction(new SetVolumeKey());
streamDeck.actions.registerAction(new SendJsonKey());
for (const k of settingKeys) streamDeck.actions.registerAction(k);

device.on("connected", (p) => log.info(`Connected to Element IV on ${p}`));

if (process.env.ELEMENT_IV_NO_CONNECT !== "1") {
  await streamDeck.connect();
  applyGlobalSettings(await streamDeck.settings.getGlobalSettings());
  streamDeck.settings.onDidReceiveGlobalSettings((ev) => applyGlobalSettings(ev.settings));
  log.info("Element IV plugin ready");
  loadOrRunSelfTest().catch((err) => log.warn(`self-test: ${err?.message ?? err}`));
}

export { device, volumeDial, profileKey, settingKeys, applyGlobalSettings, state, getConfig };
