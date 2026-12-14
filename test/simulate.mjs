// Exercises bin/device.js against a simulated Element IV that speaks the JDS JSON
// protocol over a fake serial port. Run: node test/simulate.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ElementIV, JsonFramer, clampDelta, scorePort } from "../com.awot.element-iv.sdPlugin/bin/device.js";
import { ACTIVE, buildPatch, currentValue, groupPatch, leafPatch, outputModeOf, resolvePath, stripToCurrents } from "../com.awot.element-iv.sdPlugin/bin/settings.js";
import { runSelfTest } from "../com.awot.element-iv.sdPlugin/bin/selftest.js";

// ---- Simulated device --------------------------------------------------------

/** Plain-value settings tree for the simulated device (shape taken from a real Describe dump). */
function freshSettings() {
  const band = (type, gain, freq, q) => ({ Type: type, Gain: gain, Frequency: freq, Q: q });
  const dspFor = () => ({
    Preamp: { Mode: "AUTO", Gain: 0 },
    "Output Offset": { Offset: 0 },
    Loudness: { Enabled: "OFF", ReferenceLevel: -20 },
    Balance: { Offset: 0 },
    Mixing: { Mode: "STEREO", Width: 1 },
    Crossfeed: { Enabled: "OFF", Gain: -6, Frequency: 700 },
    LoudnessLowshelf: band("LOWSHELF", 10, 70, 0.707),
    LoudnessHighshelf: band("HIGHSHELF", 10, 3500, 0.707),
    "Channel Mode": "DSP MONO",
    Left: { "Lowshelf 1": band("LOWSHELF", 0, 80, 0.707), "Peaking 1": band("PEAKING", 0, 1000, 1) },
    Right: { "Lowshelf 1": band("LOWSHELF", 0, 80, 0.707), "Peaking 1": band("PEAKING", 0, 1000, 1) },
  });
  return {
    General: { "Output Mode": "RCA", "Input Mode": "USB", "UAC Mode": "UAC2", "Inactive Mute": "DISABLED", "SPDIF mode": "XMOS S/PDIF (DSP)", "Volume mode": "XMOS" },
    DAC: { "Max Sample Rate": "192000", "Second Harmonic Compensation": -2, "Third Harmonic Compensation": -27, "SPDIF Deemphasis": "OFF", "DPLL Bandwidth": 8, "DAC Filter": "FAST ROLLOFF" },
    UI: { "Screen Timeout": "5 SECONDS", "Screen Contrast": "MEDIUM", "Font Style": "Regular", "LED Mode": "ON", "Knob Speed": "FULL", "Volume Steps": "0.5 dB", "Auto Gain Speed": "AGGRESSIVE", "Knob Button": "TOGGLE OUTPUT" },
    DSP: { Headphone: dspFor(), RCA: dspFor() },
  };
}

const CHOICES = {
  "Output Mode": ["RCA", "Headphone"], "Input Mode": ["USB", "SPDIF"], "UAC Mode": ["UAC1", "UAC2"], "Inactive Mute": ["DISABLED", "ENABLED"],
  "SPDIF mode": ["XMOS S/PDIF (DSP)", "ESS S/PDIF"], "Volume mode": ["XMOS", "ESS"], "Max Sample Rate": ["192000", "384000"],
  "SPDIF Deemphasis": ["OFF", "AUTO"], "DAC Filter": ["FAST ROLLOFF", "SLOW ROLLOFF", "MIN PHASE"], "Screen Contrast": ["LOW", "MEDIUM", "HIGH"],
  "LED Mode": ["ON", "5 MIN STANDBY", "WITH SCREEN", "OFF"], Enabled: ["OFF", "ON"], Mode: ["AUTO", "MANUAL"], Type: ["LOWSHELF", "PEAKING", "HIGHSHELF"],
  "Channel Mode": ["DSP MONO", "DSP LR"], "Screen Timeout": ["2 SECONDS", "5 SECONDS", "NEVER"], "Font Style": ["Regular", "Bold"],
  "Knob Speed": ["FULL", "HALF"], "Volume Steps": ["0.5 dB", "1.0 dB"], "Auto Gain Speed": ["DEFAULT", "AGGRESSIVE"], "Knob Button": ["TOGGLE INPUT", "TOGGLE OUTPUT"],
};
const RANGES = { Offset: [-127.5, 0], Gain: [-30, 30], ReferenceLevel: [-127, 14], Width: [0, 2], Frequency: [10, 20000], Q: [0.1, 50], "DPLL Bandwidth": [0, 15], "Second Harmonic Compensation": [-75, 75], "Third Harmonic Compensation": [-75, 75] };

/** Turns the plain settings tree into Describe's {Elements|Min/Max, Current} leaves. */
function describeFrom(node, key = "") {
  if (node !== null && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = describeFrom(v, k);
    return out;
  }
  if (key === "Offset" && node <= 0) return { Min: -127.5, Max: 0, Current: node };
  if (CHOICES[key]) return { Elements: CHOICES[key], Current: node };
  const r = RANGES[key] ?? [-1000, 1000];
  return { Min: r[0], Max: r[1], Current: node };
}

class FakeElementIV {
  /** Applies a patch; returns an error string or null. */
  applyPatch(target, patch, trail) {
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in target)) return `Unknown setting ${[...trail, k].join("/")}`;
      const cur = target[k];
      if (cur !== null && typeof cur === "object") {
        if (v === null || typeof v !== "object") return `Expected object at ${[...trail, k].join("/")}`;
        // A strict firmware wants every field of a settings object (General, a DSP item, an EQ band).
        const leafContainer = Object.values(cur).every((x) => x === null || typeof x !== "object");
        if (this.requireFullGroups && leafContainer) {
          const missing = Object.keys(cur).filter((kk) => !(kk in v));
          if (missing.length) return `Missing ${missing[0]} in ${[...trail, k].join("/")}`;
        }
        const problem = this.applyPatch(cur, v, [...trail, k]);
        if (problem) return problem;
      } else {
        let value = v;
        if (v !== null && typeof v === "object" && "Current" in v) {
          if (!this.acceptCurrentForm) return `Expected a plain value at ${[...trail, k].join("/")}`;
          value = v.Current;
        } else if (this.acceptCurrentForm) {
          return `Expected {"Current": ...} at ${[...trail, k].join("/")}`;
        }
        if (CHOICES[k] && !CHOICES[k].includes(String(value))) return `Invalid value for ${k}`;
        target[k] = typeof cur === "number" ? Number(value) : String(value);
      }
    }
    return null;
  }

  volume = { Headphone: -21.5, RCA: -30 };
  profiles = [
    { ID: 0, Name: "DCA E3 Harman", Type: "Headphone", Active: true },
    { ID: 1, Name: "Aune AR9000", Type: "Headphone", Active: false },
    { ID: 2, Name: "Edifier MR5 room", Type: "RCA", Active: true },
  ];
  requests = [];
  settings = freshSettings(); // plain values, like the real device stores them
  requireFullGroups = false; // when true, reject patches that omit siblings (a stricter firmware)
  acceptCurrentForm = false; // when true, leaves must be written as {"Current": v}
  ignoreNext = false; // simulate a lost reply
  swallowNextReply = false; // the command runs, and its answer never arrives
  wantBaud = null; // when set, only answer at this baud rate
  garble = false; // … and answer garbage at the others
  wantTerminator = undefined; // when set, only answer to commands ending with this
  coreStyleOnly = false; // when true, ignore anything that is not byte-for-byte Core-style
  framing = "nul"; // "nul" = behave like the real Element IV; "any" = answer every write
  preloadRx = ""; // bytes already sitting in the device buffer when the port is next opened
  keepRemainder = false; // worst-case firmware: answers one object per NUL and keeps the rest

  handle(cmd) {
    this.requests.push(cmd);
    const echo = cmd.CommID !== undefined ? { CommID: cmd.CommID } : {};
    if (cmd.Product !== "JDS Labs Element IV") return { Status: false, Error: "Unknown product", ...echo };
    switch (cmd.Action) {
      case "GetVolume":
        return { Status: true, Volume: this.volume[cmd.OutputMode], ...echo };
      case "UpdateVolume": {
        let d = Math.floor(cmd.Delta * 2) / 2; // "rounded down to the nearest 0.5 dB"
        d = Math.max(-10, Math.min(10, d));
        const v = Math.max(-127.5, Math.min(14, this.volume[cmd.OutputMode] + d));
        this.volume[cmd.OutputMode] = v;
        return { Status: true, Volume: v, ...echo };
      }
      case "ListProfiles":
        return { Status: true, Profiles: this.profiles.map((p) => ({ ...p })), ...echo };
      case "ActivateProfile": {
        const p = this.profiles.find((x) => x.ID === cmd.ProfileID);
        if (!p) return { Status: false, Error: "No such profile", ...echo };
        for (const q of this.profiles) if (q.Type === p.Type) q.Active = q === p;
        return { Status: true, ...echo };
      }
      case "Describe":
        return { Status: true, Firmware: "2.1.3", Configuration: describeFrom(this.settings), ...echo };
      case "Update":
      case "Audition": {
        const cfg = cmd.Configuration;
        if (!cfg || typeof cfg !== "object") return { Status: false, Error: "No Configuration", ...echo };
        const problem = this.applyPatch(this.settings, cfg, []);
        if (problem) return { Status: false, Error: problem, ...echo };
        return { Status: true, ...echo };
      }
      default:
        // The real firmware is case-sensitive: "update" (as the doc spells it) gets this reply.
        return { Status: false, Reason: "Invalid action requested", ...echo };
    }
  }
}

/** First balanced JSON object in a string (test payloads have no braces inside strings). */
function firstJson(str) {
  const start = str.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < str.length; i++) {
    if (str[i] === "{") depth++;
    else if (str[i] === "}" && --depth === 0) {
      try {
        return JSON.parse(str.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

const sim = new FakeElementIV();
let busyPorts = new Set();
let openCount = 0;
let closeCount = 0;

class FakeSerialPort extends EventEmitter {
  static async list() {
    return [
      { path: "COM3", friendlyName: "Intel(R) Active Management Technology - SOL (COM3)", manufacturer: "Intel", vendorId: "8086", productId: "7ae3" },
      { path: "COM7", friendlyName: "USB Serial Device (COM7)", manufacturer: "Microsoft", pnpId: "USB\\VID_152A&PID_8A01&MI_02\\7&1F0A&0&0002", vendorId: "152A", productId: "8A01" },
    ];
  }
  constructor({ path, baudRate }) {
    super();
    this.path = path;
    this.baudRate = baudRate;
    this.isOpen = false;
    this.signals = null;
  }
  set(opts, cb) {
    this.signals = opts;
    cb?.();
  }
  update({ baudRate }, cb) {
    this.baudRate = baudRate;
    cb?.();
  }
  open(cb) {
    if (busyPorts.has(this.path)) return cb(new Error("Opening COM7: Access denied"));
    this.rxbuf = sim.preloadRx;
    sim.preloadRx = "";
    if (!["COM3", "COM7"].includes(this.path)) return cb(new Error(`Opening ${this.path}: File not found`));
    openCount++;
    this.isOpen = true;
    cb();
  }
  write(data, cb) {
    const text = data.toString();
    cb();
    assert.ok(this.signals?.dtr === true && this.signals?.rts === true, "DTR and RTS must be raised before writing");
    if (sim.ignoreNext) {
      sim.ignoreNext = false;
      return;
    }
    let cmd;
    if (sim.framing === "nul") {
      // Like the real firmware: buffer until a NUL arrives, parse the first JSON object
      // in the buffer (cJSON ignores what follows), reply, and drop the whole buffer.
      this.rxbuf = (this.rxbuf ?? "") + text;
      const nul = this.rxbuf.indexOf("\0");
      if (nul === -1) return;
      const chunk = this.rxbuf.slice(0, nul);
      cmd = firstJson(chunk);
      this.rxbuf = sim.keepRemainder && cmd ? chunk.slice(chunk.indexOf("}", chunk.indexOf(cmd.Action)) + 1) + this.rxbuf.slice(nul + 1) : "";
      if (!cmd) return;
    } else {
      cmd = JSON.parse(text.replace(/\0+$/, "").trim());
      if (sim.coreStyleOnly && ("CommID" in cmd || !("Format Output" in cmd))) return;
      if (sim.wantBaud && this.baudRate !== sim.wantBaud) {
        if (sim.garble) setTimeout(() => this.emit("data", Buffer.from('{"St\u0000')), 5);
        return;
      }
      if (sim.wantTerminator !== undefined && !text.endsWith("}" + sim.wantTerminator)) return;
    }
    const reply = JSON.stringify(sim.handle(cmd), null, cmd["Format Output"] ? 2 : 0) + (sim.framing === "nul" ? "\0" : "\r\n");
    if (sim.swallowNextReply) {
      sim.swallowNextReply = false;
      return;
    }
    // Deliver in two chunks with a small delay to exercise the framer.
    const cut = Math.floor(reply.length / 2);
    setTimeout(() => this.emit("data", Buffer.from(reply.slice(0, cut))), 5);
    setTimeout(() => this.emit("data", Buffer.from(reply.slice(cut))), 12);
  }
  close(cb) {
    this.isOpen = false;
    closeCount++;
    this.emit("close");
    cb?.();
  }
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// ---- Unit checks -------------------------------------------------------------

{
  const got = [];
  const f = new JsonFramer((o) => got.push(o));
  f.push('junk\n{"a":1,"s":"br}ace\\"q"}\r\n{"b":');
  f.push("{\"c\":2}}\n");
  assert.deepEqual(got, [{ a: 1, s: 'br}ace"q' }, { b: { c: 2 } }]);
  console.log("ok  framer handles split objects, braces in strings, stray newlines");
}
{
  assert.equal(clampDelta(0.7), 0.5);
  assert.equal(clampDelta(-0.7), -0.5);
  assert.equal(clampDelta(25), 10);
  assert.equal(clampDelta(-25), -10);
  assert.equal(clampDelta(NaN), 0);
  console.log("ok  delta rounding (toward zero, 0.5 steps) and ±10 dB clamp");
}
{
  const ports = await FakeSerialPort.list();
  assert.equal(scorePort(ports[0]), 0);
  assert.equal(scorePort(ports[1]), 3);
  console.log("ok  auto-detect scores the 152A device, ignores Intel SOL");
}

// ---- Integration against the simulator ---------------------------------------

const dev = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
dev.configure({ port: "auto", idleCloseMs: 250 });

assert.equal(await dev.getVolume("Headphone"), -21.5);
assert.equal(dev.portPath, "COM7");
console.log("ok  GetVolume via auto-detected COM7 →", -21.5);

assert.equal(await dev.updateVolume("Headphone", 3), -18.5);
assert.equal(await dev.updateVolume("Headphone", 25), -8.5); // clamped to +10
assert.equal(await dev.updateVolume("Headphone", -0.7), -9); // rounded toward zero to -0.5
console.log("ok  UpdateVolume deltas clamp and round");

const t0 = Date.now();
const [a, b, c] = await Promise.all([dev.getVolume("RCA"), dev.updateVolume("RCA", -2), dev.getVolume("RCA")]);
assert.deepEqual([a, b, c], [-30, -32, -32]);
assert.ok(Date.now() - t0 >= 400, "three commands must be spaced ≥200 ms apart");
console.log("ok  concurrent commands are serialized 200 ms apart and matched by CommID");

assert.equal(await dev.setVolume("Headphone", -40), -40); // from -9: -10, -10, -10, -1
assert.equal(await dev.setVolume("Headphone", 5), 0); // ceiling 0 dB, never into high gain
assert.equal(await dev.setVolume("Headphone", -200), -127.5); // floor
console.log("ok  setVolume walks in ≤10 dB steps, clamps to the 0 dB ceiling and the floor");

const profiles = await dev.listProfiles();
assert.equal(profiles.length, 3);
await dev.activateProfile("1");
const after = await dev.listProfiles();
assert.equal(after.find((p) => p.ID === 1).Active, true);
assert.equal(after.find((p) => p.ID === 0).Active, false);
assert.equal(after.find((p) => p.ID === 2).Active, true, "RCA profile untouched");
console.log("ok  ListProfiles / ActivateProfile");

await assert.rejects(() => dev.activateProfile(99), (e) => e.code === "REJECTED");
console.log("ok  Status:false becomes a REJECTED error");

sim.ignoreNext = true;
await assert.rejects(() => dev.getVolume("Headphone"), (e) => e.code === "TIMEOUT");
assert.equal(await dev.getVolume("Headphone"), -127.5, "queue keeps working after a timeout");
console.log("ok  lost reply → TIMEOUT, queue recovers");

{
  // An answer and the next command can fall into the same millisecond: a slow answer, with the
  // next command already waiting. If that command is a volume step and its own answer is lost,
  // it must not be taken for one that is stuck behind a leftover and sent a second time. The
  // clock stands still here, so that everything falls into one millisecond.
  const clock = Date.now;
  const now = clock();
  Date.now = () => now;
  try {
    assert.equal(await dev.getVolume("RCA"), -32);
    const sent = sim.requests.length;
    sim.swallowNextReply = true;
    await assert.rejects(() => dev.updateVolume("RCA", -2), (e) => e.code === "TIMEOUT");
    assert.equal(sim.requests.slice(sent).filter((r) => r.Action === "UpdateVolume").length, 1, "the step went out once");
    assert.equal(sim.volume.RCA, -34, "and ran once");
  } finally {
    Date.now = clock;
  }
  assert.equal(await dev.getVolume("RCA"), -34, "the level tells that it ran");
  assert.equal(await dev.updateVolume("RCA", 2), -32); // as it was, for the checks that follow
  console.log("ok  a step whose answer is lost is not sent again, even in the millisecond of the answer before it");
}

const d = await dev.send({ Action: "Describe", "Format Output": true });
assert.equal(d.Firmware, "2.1.3");
console.log("ok  pretty-printed replies parse");

assert.ok(dev.connected);
await new Promise((r) => setTimeout(r, 400));
assert.ok(!dev.connected, "port should be released after idle timeout");
const opensBefore = openCount;
assert.equal(await dev.getVolume("RCA"), -32);
assert.equal(openCount, opensBefore + 1, "port reopened on demand");
console.log("ok  idle release and reopen on demand");

await dev.close();
busyPorts.add("COM7");
await assert.rejects(() => dev.getVolume("Headphone"), (e) => e.code === "PORT_BUSY" && /Core/.test(e.message));
busyPorts.delete("COM7");
console.log("ok  busy port (Core open) → PORT_BUSY with a helpful message");

dev.configure({ port: "COM9" });
await assert.rejects(() => dev.getVolume("Headphone"), (e) => e.code === "PORT_NOT_FOUND" && /COM9/.test(e.message));
console.log("ok  explicit port setting is honored (COM9 → PORT_NOT_FOUND)");

// ---- Framing probe -------------------------------------------------------------
{
  // The real-world case first: plugin configured with "\n" (the old default) against the
  // NUL-framed firmware. The first command sits in the device buffer until the probe's
  // "\0" attempt flushes it, which yields a late reply; the probe must treat that as proof.
  const legacyCfg = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
  legacyCfg.configure({ port: "auto", idleCloseMs: 0, terminator: "\n" });
  const rwEvents = [];
  legacyCfg.on("probe", (ev) => rwEvents.push(ev));
  const t0 = Date.now();
  assert.equal(typeof (await legacyCfg.getVolume("Headphone")), "number");
  const rwFound = rwEvents.find((e) => e.state === "found");
  assert.deepEqual({ baudRate: rwFound.baudRate, terminator: rwFound.terminator, commId: rwFound.commId }, { baudRate: 115200, terminator: "\0", commId: true });
  assert.equal(legacyCfg.config.terminator, "\0");
  assert.equal((await legacyCfg.listProfiles()).length, 3);
  console.log(`ok  "\\n" config vs NUL-framed firmware → probe detects the late reply and switches to "\\0" in ${Date.now() - t0} ms`);
  await legacyCfg.close();

  // Leftover unterminated bytes from an earlier session must not derail the first command.
  {
    const dirty = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
    dirty.configure({ port: "auto", idleCloseMs: 0 });
    sim.preloadRx = '{"Format Output":true,"Action":"GetVolume","OutputMode":"Headphone","Product":"JDS Labs Element IV"}\n{"Product":"JDS Labs Element IV","Action":"Describe"}';
    const dirtyEvents = [];
    dirty.on("probe", (ev) => dirtyEvents.push(ev));
    const n = sim.requests.length;
    assert.equal(await dirty.getVolume("RCA"), sim.volume.RCA);
    assert.equal(dirtyEvents.length, 0, "no probe needed");
    assert.equal(sim.requests.length - n, 2, "flush answered the leftover, then our command");
    console.log("ok  leftover bytes in the device buffer are flushed on open; first command answers correctly");
    await dirty.close();
  }

  // The firmware is case-sensitive about action names: the doc's "update"/"audition" are refused
  // with "Invalid action requested" (seen on firmware 2.1.3); applySettings must send Core's
  // "Update"/"Audition" and "Format Output": true.
  {
    const cs = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 2500 });
    cs.configure({ port: "auto", idleCloseMs: 0 });
    await assert.rejects(cs.send({ Action: "update", Configuration: { UI: { "Screen Contrast": "MEDIUM" } } }), /Invalid action requested/);
    const from = sim.requests.length;
    await cs.applySettings({ UI: { "Screen Contrast": "MEDIUM" } }, "update");
    await cs.applySettings({ DSP: { RCA: { "Output Offset": { Offset: 0 } } } }, "audition");
    assert.deepEqual(sim.requests.slice(from).map((r) => [r.Action, r["Format Output"]]), [["Update", true], ["Audition", true]]);
    console.log("ok  applySettings sends Core's \"Update\"/\"Audition\" (the doc's lowercase names are refused by the firmware)");
    await cs.close();
  }

  // Worst case seen in a real log: the probe of an earlier session left a pile of unterminated
  // commands behind and the firmware answers them one per terminator. The flush clears a few,
  // the first command's reply is spent on another, and the fast re-send (no 2.5 s timeout) must
  // bring the device back in step.
  {
    const pile = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 2500 });
    pile.configure({ port: "auto", idleCloseMs: 0 });
    sim.keepRemainder = true;
    sim.preloadRx = Array.from({ length: 5 }, (_, i) => `{"Product":"JDS Labs Element IV","Action":"GetVolume","OutputMode":"Headphone","CommID":"sd-${90 + i}"}\n`).join("");
    const t = Date.now();
    assert.equal(await pile.getVolume("RCA"), sim.volume.RCA);
    const took = Date.now() - t;
    assert.ok(took < 1800, `recovered without waiting out a timeout (${took} ms)`);
    assert.equal((await pile.describe()).Firmware, "2.1.3", "and the next command is matched normally");
    console.log(`ok  five leftover commands + one-per-NUL firmware: flush + fast re-send recover in ${took} ms`);
    sim.keepRemainder = false;
    await pile.close();
  }

  sim.framing = "any";
  // A device that only answers commands ending in CRLF.
  const picky = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
  picky.configure({ port: "auto", idleCloseMs: 0 });
  sim.wantTerminator = "\r\n";
  const events = [];
  picky.on("probe", (ev) => events.push(ev));
  const t1 = Date.now();
  const v = await picky.getVolume("Headphone");
  assert.equal(typeof v, "number");
  assert.equal(events[0]?.state, "start");
  const found = events.find((e) => e.state === "found");
  assert.deepEqual({ baudRate: found.baudRate, terminator: found.terminator, commId: found.commId }, { baudRate: 115200, terminator: "\r\n", commId: true });
  assert.equal(picky.config.terminator, "\r\n");
  assert.ok(picky.verified);
  assert.equal(await picky.getVolume("RCA"), sim.volume.RCA, "later commands use the found framing without re-probing");
  assert.equal(events.filter((e) => e.state === "start").length, 1);
  console.log(`ok  probe found CRLF framing on a picky device in ${Date.now() - t1} ms, then kept using it`);
  sim.wantTerminator = undefined;
  await picky.close();

  // A device that only listens at 9600 baud.
  const slow = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
  slow.configure({ port: "auto", idleCloseMs: 0 });
  sim.wantBaud = 9600;
  const slowEvents = [];
  slow.on("probe", (ev) => slowEvents.push(ev));
  const t2 = Date.now();
  assert.equal(typeof (await slow.getVolume("Headphone")), "number");
  const sf = slowEvents.find((e) => e.state === "found");
  assert.deepEqual({ baudRate: sf.baudRate, terminator: sf.terminator }, { baudRate: 9600, terminator: "\n" });
  assert.equal(slow.config.baudRate, 9600);
  assert.equal(await slow.getVolume("RCA"), sim.volume.RCA);
  console.log(`ok  probe found 9600 baud on a slow device in ${Date.now() - t2} ms`);
  sim.wantBaud = null;
  await slow.close();

  // The same device, sending garbage at every other speed: no reason to stop looking.
  const noisy = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
  noisy.configure({ port: "auto", idleCloseMs: 0 });
  Object.assign(sim, { wantBaud: 9600, garble: true });
  assert.equal(typeof (await noisy.getVolume("Headphone")), "number");
  assert.equal(noisy.config.baudRate, 9600);
  console.log("ok  garbled answers on the wrong settings do not stop the probe");
  Object.assign(sim, { wantBaud: null, garble: false });
  await noisy.close();

  // A port that never answers: probe gives up and reports "none".
  const deaf = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
  deaf.configure({ port: "auto", idleCloseMs: 0 });
  sim.wantBaud = 1; // impossible
  const deafEvents = [];
  deaf.on("probe", (ev) => deafEvents.push(ev));
  await assert.rejects(() => deaf.getVolume("Headphone"), (e) => e.code === "TIMEOUT" && /0 byte/.test(e.message));
  assert.equal(deafEvents.at(-1)?.state, "none");
  assert.equal(deaf.config.baudRate, 115200, "configured baud restored after a failed probe");
  await assert.rejects(() => deaf.getVolume("Headphone"), (e) => e.code === "TIMEOUT");
  assert.equal(deafEvents.filter((e) => e.state === "start").length, 1, "no second probe within the cooldown");
  console.log("ok  silent port → probe reports none, restores baud, no probe storm");
  sim.wantBaud = null;
  sim.wantTerminator = undefined;
  await deaf.close();

  // A device that only understands Core's exact payload (no CommID): probe switches to that mode.
  sim.coreStyleOnly = true;
  const legacy = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
  legacy.configure({ port: "auto", idleCloseMs: 0 });
  const legacyEvents = [];
  legacy.on("probe", (ev) => legacyEvents.push(ev));
  assert.equal(await legacy.getVolume("Headphone"), sim.volume.Headphone);
  const lf = legacyEvents.find((e) => e.state === "found");
  assert.equal(lf.commId, false);
  assert.equal(legacy.config.commId, false);
  assert.equal((await legacy.listProfiles()).length, 3, "CommID-less replies are paired by order");
  assert.equal(await legacy.updateVolume("RCA", -1), sim.volume.RCA);
  console.log("ok  Core-only device → probe switches to CommID-less mode and later commands work");
  sim.coreStyleOnly = false;
  await legacy.close();
  sim.framing = "nul";
}

// ---- Settings model & self-test --------------------------------------------------
{
  const cfg = describeFrom(freshSettings());
  assert.equal(currentValue(cfg, ["General", "Output Mode"]), "RCA");
  assert.equal(outputModeOf(cfg), "RCA");
  assert.deepEqual(resolvePath(["DSP", ACTIVE, "Loudness", "Enabled"], "RCA"), ["DSP", "RCA", "Loudness", "Enabled"]);
  assert.deepEqual(leafPatch(["General", "Output Mode"], "Headphone"), { General: { "Output Mode": "Headphone" } });
  assert.deepEqual(leafPatch(["General", "Output Mode"], "Headphone", "current"), { General: { "Output Mode": { Current: "Headphone" } } });
  const gp = groupPatch(cfg, ["General", "Output Mode"], "Headphone");
  assert.deepEqual(Object.keys(gp.General).sort(), Object.keys(cfg.General).sort(), "group patch resends every sibling");
  assert.equal(gp.General["Output Mode"], "Headphone");
  assert.equal(gp.General["UAC Mode"], "UAC2");
  const dp = groupPatch(cfg, ["DSP", "RCA", "Loudness", "Enabled"], "ON");
  assert.deepEqual(dp, { DSP: { RCA: { Loudness: { Enabled: "ON", ReferenceLevel: -20 } } } }, "DSP item patch resends the item's other fields");
  assert.deepEqual(stripToCurrents(cfg.UI), freshSettings().UI);
  console.log("ok  settings helpers: paths, leaf/group patches, stripToCurrents");

  const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
  for (const variant of [
    { name: "lenient firmware (partial, bare)", requireFullGroups: false, acceptCurrentForm: false, expect: { partialUpdates: true, valueForm: "bare" } },
    { name: "strict firmware (full groups)", requireFullGroups: true, acceptCurrentForm: false, expect: { partialUpdates: false, valueForm: "bare" } },
    { name: "firmware wanting {Current} leaves", requireFullGroups: false, acceptCurrentForm: true, expect: { partialUpdates: true, valueForm: "current" } },
  ]) {
    sim.settings = freshSettings();
    sim.requireFullGroups = variant.requireFullGroups;
    sim.acceptCurrentForm = variant.acceptCurrentForm;
    const before = JSON.stringify(sim.settings);
    const dev2 = new ElementIV({ logger: quiet, SerialPort: FakeSerialPort, timeoutMs: 300 });
    dev2.configure({ port: "auto", idleCloseMs: 0 });
    const res = await runSelfTest(dev2, { log: quietLog });
    assert.equal(res.caps.partialUpdates, variant.expect.partialUpdates, `${variant.name}: partialUpdates`);
    assert.equal(res.caps.valueForm, variant.expect.valueForm, `${variant.name}: valueForm`);
    assert.equal(res.caps.audition, true, `${variant.name}: audition`);
    assert.equal(res.caps.outputSwitch, "untested", `${variant.name}: no blind output switch in the self-test`);
    assert.ok(!sim.requests.slice(-40).some((r) => r.Configuration?.General?.["Output Mode"]), `${variant.name}: self-test never touched Output Mode`);
    assert.equal(JSON.stringify(sim.settings), before, `${variant.name}: every change reverted`);
    // the keys would then build patches the device accepts
    const cfgNow = describeFrom(sim.settings);
    const patch = buildPatch(cfgNow, ["DSP", "RCA", "Output Offset", "Offset"], -127.5, res.caps);
    assert.equal(sim.applyPatch(sim.settings, patch, []), null, `${variant.name}: mute patch accepted`);
    assert.equal(sim.settings.DSP.RCA["Output Offset"].Offset, -127.5);
    sim.settings.DSP.RCA["Output Offset"].Offset = 0;
    console.log(`ok  self-test learns ${variant.name} → ${JSON.stringify(res.caps)} and leaves the device as it was`);
    await dev2.close();
  }
  sim.requireFullGroups = false;
  sim.acceptCurrentForm = false;
}

assert.ok(sim.requests.every((r) => r.Product === "JDS Labs Element IV"), "every command names the product");
assert.ok(sim.requests.every((r) => typeof r.CommID === "string" || r["Format Output"] === true), "CommID on every command except Core-style ones");
console.log(`\nall checks passed (${sim.requests.length} commands exchanged, ${closeCount} port closes)`);
process.exit(0);
