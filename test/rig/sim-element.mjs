// A simulated Element IV on a simulated USB bus, for the end-to-end tests.
//
// It lives in the test process and is reached over TCP by rig/fake-serialport.mjs, which
// stands in for the operating system's serial driver inside the real plugin process. The
// settings tree has the shape of a real Describe dump (firmware 2.4.0); the framing is the
// firmware's own: collect bytes, parse one command per NUL, end every reply with a NUL.

import net from "node:net";

const band = (type, gain, freq, q) => ({ Type: type, Gain: gain, Frequency: freq, Q: q });

function dsp() {
  return {
    Preamp: { Mode: "AUTO", Gain: 0 },
    "Output Offset": { Offset: 0 },
    Loudness: { Enabled: "OFF", ReferenceLevel: -20 },
    Balance: { Offset: 0 },
    Crossfeed: { Enabled: "OFF", Gain: -6, Frequency: 700 },
    "Channel Mode": "DSP MONO",
    Left: { "Lowshelf 1": band("LOWSHELF", 0, 80, 0.707), "Peaking 1": band("PEAKING", 0, 1000, 1) },
    Right: { "Lowshelf 1": band("LOWSHELF", 0, 80, 0.707), "Peaking 1": band("PEAKING", 0, 1000, 1) },
  };
}

export function freshSettings() {
  return {
    General: { "Output Mode": "RCA", "Input Mode": "USB", "UAC Mode": "UAC2", "Inactive Mute": "DISABLED" },
    DAC: { "Max Sample Rate": "192000", "DAC Filter": "FAST ROLLOFF" },
    UI: { "Screen Timeout": "5 SECONDS", "Screen Contrast": "MEDIUM", "LED Mode": "ON", "Knob Button": "TOGGLE OUTPUT" },
    DSP: { Headphone: dsp(), RCA: dsp() },
  };
}

const CHOICES = {
  "Output Mode": ["RCA", "Headphone"], "Input Mode": ["USB", "SPDIF"], "UAC Mode": ["Auto", "UAC2", "Set UAC1"], "Inactive Mute": ["DISABLED", "ENABLED"],
  "Max Sample Rate": ["192000", "384000"], "DAC Filter": ["FAST ROLLOFF", "SLOW ROLLOFF", "MIN PHASE"], "Screen Contrast": ["LOW", "MEDIUM", "HIGH"],
  "LED Mode": ["ON", "5 MIN STANDBY", "WITH SCREEN", "OFF"], Enabled: ["OFF", "ON"], Mode: ["AUTO", "MANUAL"], Type: ["LOWSHELF", "PEAKING", "HIGHSHELF"],
  "Channel Mode": ["DSP MONO", "DSP LR"], "Screen Timeout": ["2 SECONDS", "5 SECONDS", "NEVER"], "Knob Button": ["TOGGLE INPUT", "TOGGLE OUTPUT"],
};

function describeFrom(node, key = "") {
  if (node !== null && typeof node === "object") return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, describeFrom(v, k)]));
  if (CHOICES[key]) return { Elements: CHOICES[key], Current: node };
  if (key === "Offset") return { Min: -127.5, Max: 0, Current: node };
  return { Min: -1000, Max: 20000, Current: node };
}

/** The first balanced JSON object in a string and where it ends. */
function firstJson(text) {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try {
        return { cmd: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
      } catch {
        return null;
      }
    }
  }
  return null;
}

export class SimElement {
  volume = { Headphone: -40, RCA: -30 };
  settings = freshSettings();
  profiles = [
    { ID: 0, Name: "DCA E3 Harman", Type: "Headphone", Active: true },
    { ID: 1, Name: "Aune AR9000", Type: "Headphone", Active: false },
    { ID: 2, Name: "MR5 room", Type: "RCA", Active: true },
    { ID: 3, Name: "Flat", Type: "RCA", Active: false },
  ];
  firmware = "2.4.0";
  profileBrings = {}; // profile ID → what activating it also sets in its output's DSP settings, e.g. { Loudness: { Enabled: "ON" } }

  // Faults and firmware variants the tests switch on and off.
  plugged = true;
  busy = false; // another program (JDS Labs Core) holds the port
  silent = false; // on the bus, but answers nothing and executes nothing
  keepRemainder = true; // true: one buffered command per NUL, the rest stays (what the README describes)
  dropReplies = 0; // execute, but lose this many replies
  truncateReplies = 0; // cut this many replies short (still NUL-terminated)
  replyDelayMs = 15;
  describeDelayMs = 60;
  rx = ""; // the firmware's receive buffer; it survives closing the port

  /** Every command executed, with the time it ran and the resulting volumes. */
  log = [];
  peak = { Headphone: -Infinity, RCA: -Infinity }; // loudest level each output has been at
  opens = 0;
  #server;
  #sockets = new Set();
  #handles = new Map(); // handle → socket
  #nextHandle = 1;
  #busyUntil = 0;

  async listen() {
    this.#server = net.createServer((socket) => {
      this.#sockets.add(socket);
      socket.on("close", () => {
        this.#sockets.delete(socket);
        for (const [h, s] of this.#handles) if (s === socket) this.#handles.delete(h);
      });
      socket.on("error", () => {});
      let buf = "";
      socket.setEncoding("utf8");
      socket.on("data", (d) => {
        buf += d;
        for (let i; (i = buf.indexOf("\n")) !== -1; buf = buf.slice(i + 1)) this.#onDriverCall(socket, JSON.parse(buf.slice(0, i)));
      });
    });
    await new Promise((r) => this.#server.listen(0, "127.0.0.1", r));
    return this.#server.address().port;
  }

  async stop() {
    for (const s of this.#sockets) s.destroy();
    await new Promise((r) => this.#server.close(r));
  }

  get openHandles() {
    return this.#handles.size;
  }

  get muted() {
    return Object.fromEntries(Object.entries(this.settings.DSP).map(([k, v]) => [k, v["Output Offset"].Offset <= -127]));
  }

  get output() {
    return this.settings.General["Output Mode"];
  }

  /** The user's hand on the amp itself. */
  turnKnobTo(db, output = this.output) {
    this.volume[output] = db;
  }
  pressKnob() {
    this.settings.General["Output Mode"] = this.output === "RCA" ? "Headphone" : "RCA";
  }

  /** Pull the USB cable / switch the amp off. With readFails=false only writes notice (a handle gone stale over sleep). */
  unplug({ readFails = true } = {}) {
    this.plugged = false;
    this.rx = "";
    for (const [handle, socket] of this.#handles) socket.write(JSON.stringify({ ev: "gone", handle, readFails }) + "\n");
    this.#handles.clear();
  }
  plug() {
    this.plugged = true;
  }

  countOf(action) {
    return this.log.filter((e) => e.cmd.Action === action).length;
  }

  #onDriverCall(socket, msg) {
    const reply = (extra) => socket.write(JSON.stringify({ id: msg.id, ...extra }) + "\n");
    switch (msg.op) {
      case "list":
        return reply({
          ports: [
            { path: "COM3", friendlyName: "Intel(R) Active Management Technology - SOL (COM3)", manufacturer: "Intel", vendorId: "8086", productId: "7ae3" },
            ...(this.plugged ? [{ path: "COM7", friendlyName: "USB Serial Device (COM7)", manufacturer: "Microsoft", pnpId: "USB\\VID_152A&PID_8A01&MI_02\\7&1F0A&0&0002", vendorId: "152A", productId: "8A01" }] : []),
          ],
        });
      case "open": {
        if (msg.path !== "COM7" || !this.plugged) return reply({ error: `Opening ${msg.path}: File not found` });
        if (this.busy || this.#handles.size) return reply({ error: `Opening ${msg.path}: Access denied` });
        this.opens++;
        const handle = this.#nextHandle++;
        this.#handles.set(handle, socket);
        return reply({ handle });
      }
      case "write":
        if (!this.#handles.has(msg.handle)) return reply({ error: "Writing to COM port (GetOverlappedResult): Unknown error code 433" });
        reply({});
        return this.#onBytes(msg.handle, Buffer.from(msg.data, "base64").toString("utf8"));
      case "close":
        this.#handles.delete(msg.handle);
        return reply({});
      default:
        return reply({});
    }
  }

  #onBytes(handle, text) {
    if (this.silent) return;
    for (const ch of text) {
      if (ch !== "\0") {
        this.rx += ch;
        continue;
      }
      const hit = firstJson(this.rx);
      this.rx = hit && this.keepRemainder ? this.rx.slice(hit.end) : "";
      if (hit) this.#execute(handle, hit.cmd);
    }
  }

  #execute(handle, cmd) {
    const res = this.handle(cmd);
    for (const out of ["Headphone", "RCA"]) this.peak[out] = Math.max(this.peak[out], this.volume[out]);
    this.log.push({ t: Date.now(), cmd, volume: { ...this.volume } });
    if (this.dropReplies > 0) return void this.dropReplies--;
    let text = JSON.stringify(res, null, cmd["Format Output"] ? 2 : 0);
    if (this.truncateReplies > 0) {
      this.truncateReplies--;
      text = text.slice(0, Math.floor(text.length / 2));
    }
    const bytes = Buffer.from(text + "\0");
    const at = Math.max(Date.now(), this.#busyUntil) + (cmd.Action === "Describe" ? this.describeDelayMs : this.replyDelayMs);
    this.#busyUntil = at;
    const half = Math.ceil(bytes.length / 2);
    setTimeout(() => {
      const socket = this.#handles.get(handle);
      if (!socket) return;
      for (const part of [bytes.subarray(0, half), bytes.subarray(half)]) socket.write(JSON.stringify({ ev: "data", handle, data: part.toString("base64") }) + "\n");
    }, at - Date.now());
  }

  /** The firmware's command handler. */
  handle(cmd) {
    const echo = cmd.CommID !== undefined ? { CommID: cmd.CommID } : {};
    if (cmd.Product !== "JDS Labs Element IV") return { Status: false, Reason: "Unknown product", ...echo };
    switch (cmd.Action) {
      case "GetVolume":
        return { Status: true, Volume: this.volume[cmd.OutputMode], ...echo };
      case "UpdateVolume": {
        const d = Math.max(-10, Math.min(10, Math.floor(cmd.Delta * 2) / 2));
        this.volume[cmd.OutputMode] = Math.max(-127.5, Math.min(14, this.volume[cmd.OutputMode] + d));
        return { Status: true, Volume: this.volume[cmd.OutputMode], ...echo };
      }
      case "ListProfiles":
        return { Status: true, Profiles: this.profiles.map((p) => ({ ...p })), ...echo };
      case "ActivateProfile": {
        const p = this.profiles.find((x) => x.ID === cmd.ProfileID);
        if (!p) return { Status: false, Reason: "No such profile", ...echo };
        for (const q of this.profiles) if (q.Type === p.Type) q.Active = q === p;
        this.#patch(this.settings.DSP[p.Type], this.profileBrings[p.ID] ?? {}, []);
        return { Status: true, ...echo };
      }
      case "Describe":
        return { Status: true, Firmware: this.firmware, Configuration: describeFrom(this.settings), ...echo };
      case "Update":
      case "Audition": {
        const problem = this.#patch(this.settings, cmd.Configuration ?? {}, []);
        return problem ? { Status: false, Reason: problem, ...echo } : { Status: true, ...echo };
      }
      default:
        return { Status: false, Reason: "Invalid action requested", ...echo };
    }
  }

  #patch(target, patch, trail) {
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in target)) return `Unknown setting ${[...trail, k].join("/")}`;
      if (target[k] !== null && typeof target[k] === "object") {
        const problem = this.#patch(target[k], v, [...trail, k]);
        if (problem) return problem;
      } else {
        if (CHOICES[k] && !CHOICES[k].includes(String(v))) return `Invalid value for ${k}`;
        target[k] = typeof target[k] === "number" ? Number(v) : String(v);
      }
    }
    return null;
  }
}
