// Serial/JSON protocol layer for the JDS Labs Element IV.
//
// The Element IV exposes a USB CDC virtual COM port that speaks a JSON protocol
// (see json-protocol.md from JDS Labs). This module owns the port, queues
// commands 200 ms apart (same spacing Core uses), matches replies by CommID,
// and releases the port when idle so JDS Labs Core can still connect.
//
// Because JDS Labs does not document the framing (line terminator) or the
// line speed the CDC port expects, the first time a command gets no reply the
// module probes the common combinations once and remembers what worked.

import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";

export const PRODUCT = "JDS Labs Element IV";

// USB vendor IDs the Element IV shows up under (JDS Labs / XMOS).
export const JDS_VENDOR_IDS = new Set(["152a", "20b1"]);

export const COMMAND_SPACING_MS = 200; // Core processes commands sequentially with 200 ms intervals
export const DEFAULT_RESPONSE_TIMEOUT_MS = 2500;
export const DEFAULT_IDLE_CLOSE_MS = 15000;

// Framing / speed candidates, in the order they are tried by the probe.
// The Element IV firmware parses its receive buffer when a NUL byte arrives (cJSON
// works on C strings) and NUL-terminates its replies too, so "\0" is the default.
export const TERMINATORS = ["\0", "\n", "\r\n", ""];
export const BAUD_RATES = [115200, 9600, 921600, 230400, 460800, 57600, 38400];
export const DEFAULT_TERMINATOR = TERMINATORS[0];
export const DEFAULT_BAUD_RATE = BAUD_RATES[0];
const PROBE_TIMEOUT_MS = 700;
const DRIVER_TIMEOUT_MS = 1500; // how long the operating system may take over a write or a close
const OPEN_TIMEOUT_MS = 6000; // … and over opening a port
// Byte-for-byte what JDS Labs Core sends (seen in its debug console): no CommID, "Format Output" first.
const CORE_STYLE_GET_VOLUME = '{"Format Output":true,"Action":"GetVolume","OutputMode":"Headphone","Product":"JDS Labs Element IV"}';
const CORE_STYLE_DESCRIBE = '{"Product":"JDS Labs Element IV","Format Output":true,"Action":"Describe"}';

/** Runs a command and resolves with its output (never rejects). */
function run(cmd, args) {
  return new Promise((resolve) =>
    execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (err, stdout, stderr) =>
      resolve({ err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }),
    ),
  );
}
const PROBE_MIN_INTERVAL_MS = 5 * 60 * 1000;

export const MAX_DELTA_DB = 10; // UpdateVolume accepts ±10 dB per command
export const MIN_VOLUME_DB = -127.5;
export const MAX_VOLUME_DB = 14; // top of high gain
export const LOW_GAIN_MAX_DB = 0; // anything above this is high gain

export const OUTPUT_MODES = ["Headphone", "RCA"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DeviceError extends Error {
  constructor(message, code = "DEVICE", extra = undefined) {
    super(message);
    this.name = "DeviceError";
    this.code = code;
    this.extra = extra;
  }
}

/** Round toward zero to the nearest 0.5 dB step, then clamp to ±MAX_DELTA_DB. */
export function clampDelta(delta) {
  if (!Number.isFinite(delta)) return 0;
  const halves = Math.trunc(delta * 2) / 2;
  return Math.max(-MAX_DELTA_DB, Math.min(MAX_DELTA_DB, halves));
}

/** Round to the nearest 0.5 dB. */
export function roundHalf(v) {
  return Math.round(v * 2) / 2;
}

export function normalizeMode(mode) {
  return mode === "RCA" ? "RCA" : "Headphone";
}

/**
 * Extracts complete JSON objects from a byte stream, regardless of whether the
 * device terminates replies with a newline. Handles strings/escapes and objects
 * split across chunks.
 */
export class JsonFramer {
  constructor(onObject, onError = () => {}) {
    this.onObject = onObject;
    this.onError = onError;
    this.reset();
  }

  reset() {
    this.buf = "";
    this.depth = 0;
    this.inString = false;
    this.escaped = false;
  }

  push(text) {
    for (const ch of text) {
      if (ch === "\0") {
        // The firmware ends every reply with a NUL, and JSON text cannot contain one. Inside an
        // object it means the reply was cut short: drop it, or every later reply would be
        // swallowed as its continuation.
        if (this.depth > 0) {
          const cut = this.buf;
          this.reset();
          this.onError(new Error("the reply was cut short"), cut);
        }
        continue;
      }
      if (this.depth === 0) {
        if (ch !== "{") continue; // skip anything between objects (newlines, noise)
        this.buf = "";
      }
      this.buf += ch;
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (ch === "\\") this.escaped = true;
        else if (ch === '"') this.inString = false;
        continue;
      }
      if (ch === '"') this.inString = true;
      else if (ch === "{") this.depth++;
      else if (ch === "}") {
        this.depth--;
        if (this.depth === 0) {
          const text = this.buf;
          this.buf = "";
          try {
            this.onObject(JSON.parse(text));
          } catch (err) {
            this.onError(err, text);
          }
        }
      }
      if (this.buf.length > 1_000_000) this.reset(); // runaway guard
    }
  }
}

/** Score a serial port listing entry: higher = more likely the Element IV. */
export function scorePort(p) {
  const vid = String(p.vendorId ?? "").toLowerCase();
  const text = [p.friendlyName, p.manufacturer, p.pnpId, p.path].filter(Boolean).join(" ").toLowerCase();
  if (JDS_VENDOR_IDS.has(vid)) return 3;
  if (/vid_152a|vid_20b1/.test(text)) return 3;
  if (/jds|element/.test(text)) return 2;
  return 0;
}

function describePort(p) {
  const name = p.friendlyName || p.manufacturer || p.pnpId || "";
  return name ? `${p.path} (${name})` : p.path;
}

function detailPort(p) {
  return `${p.path} [${p.friendlyName || "?"} | mfr ${p.manufacturer || "?"} | VID ${p.vendorId || "-"} PID ${p.productId || "-"} | ${p.pnpId || ""}] score=${p.score}`;
}

function classifyOpenError(err, path) {
  const msg = String(err?.message ?? err);
  if (/access denied|permission denied|ebusy|resource busy|in use|being used/i.test(msg)) {
    return new DeviceError(
      `${path} is busy. Close JDS Labs Core (the app or the browser tab) and try again.`,
      "PORT_BUSY",
      msg,
    );
  }
  if (/not found|enoent|cannot find|no such file/i.test(msg)) {
    return new DeviceError(`${path} was not found. Is the Element IV on and connected by USB?`, "PORT_NOT_FOUND", msg);
  }
  return new DeviceError(`Could not open ${path}: ${msg}`, "OPEN_FAILED", msg);
}

const printable = (buf) => JSON.stringify(buf.toString("latin1").slice(0, 160));

export class ElementIV extends EventEmitter {
  #SerialPort;
  #logger;
  #config = {
    port: "auto",
    idleCloseMs: DEFAULT_IDLE_CLOSE_MS,
    baudRate: DEFAULT_BAUD_RATE,
    terminator: DEFAULT_TERMINATOR,
    commId: true, // false = talk exactly like Core (no CommID; replies matched by order)
  };
  #timeoutMs;
  #port = null;
  #connections = 0;
  #portPath = null;
  #portBaud = null;
  #opening = null;
  #framer = null;
  #decoder = null;
  #pending = new Map();
  #seq = 0;
  #chain = Promise.resolve();
  #queued = 0;
  #lastWrite = 0;
  #idleTimer = null;
  #rawBytes = 0;
  #replies = 0; // how many objects the device has sent; counted, because two can share a millisecond
  #flushing = false;
  #salvage = null; // { id, reply } while draining: the command whose own answer may still come
  #modeLogged = false;
  #closing = Promise.resolve(); // the last close() still in progress
  #everReplied = false;
  #probing = false;
  #lastProbeAt = 0;
  #lastPortListing = "";

  /**
   * @param {object} [opts]
   * @param {object} [opts.logger] anything with debug/info/warn/error
   * @param {Function} [opts.SerialPort] serial port constructor (defaults to the `serialport` package; injectable for tests)
   * @param {number} [opts.timeoutMs] reply timeout
   */
  constructor({ logger, SerialPort, timeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS } = {}) {
    super();
    this.#logger = logger ?? console;
    this.#SerialPort = SerialPort ?? null;
    this.#timeoutMs = timeoutMs;
  }

  /** @param {{port?: string, idleCloseMs?: number, baudRate?: number, terminator?: string}} cfg */
  configure(cfg = {}) {
    const next = { ...this.#config, ...cfg };
    if (!next.port) next.port = "auto";
    if (!Number.isFinite(Number(next.baudRate)) || Number(next.baudRate) <= 0) next.baudRate = DEFAULT_BAUD_RATE;
    next.baudRate = Number(next.baudRate);
    if (typeof next.terminator !== "string") next.terminator = DEFAULT_TERMINATOR;
    next.commId = next.commId !== false;
    const portChanged = next.port !== this.#config.port;
    this.#config = next;
    if (portChanged && this.#port) {
      this.#everReplied = false;
      this.close().catch(() => {});
    }
    this.#touchIdle();
  }

  get config() {
    return { ...this.#config };
  }

  /** How many times the port has been opened; a new number means a new connection. */
  get connections() {
    return this.#connections;
  }

  get connected() {
    return Boolean(this.#port?.isOpen);
  }

  get portPath() {
    return this.#portPath;
  }

  /** True once the device has answered at least one command with the current settings. */
  get verified() {
    return this.#everReplied;
  }

  async #getSerialPort() {
    if (this.#SerialPort) return this.#SerialPort;
    try {
      const mod = await import("serialport");
      this.#SerialPort = mod.SerialPort ?? mod.default?.SerialPort;
    } catch (err) {
      throw new DeviceError(
        `The "serialport" module failed to load (${err?.message ?? err}). Run "npm install" inside the plugin folder.`,
        "NO_SERIALPORT",
      );
    }
    return this.#SerialPort;
  }

  /** Lists serial ports, each with `likely` = true when it looks like the Element IV. */
  async listPorts() {
    const SerialPort = await this.#getSerialPort();
    const ports = await SerialPort.list();
    return ports.map((p) => ({ ...p, score: scorePort(p), likely: scorePort(p) > 0 }));
  }

  /** Whether the port we would use is on the bus right now. Opens nothing. */
  async present() {
    const ports = await this.listPorts();
    const wanted = this.#config.port;
    return ports.some((p) => (wanted && wanted !== "auto" ? p.path === wanted : p.likely));
  }

  #logPorts(ports) {
    const listing = ports.map(detailPort).join("; ") || "none";
    if (listing === this.#lastPortListing) return;
    this.#lastPortListing = listing;
    this.#logger.info?.(`Serial ports: ${listing}`);
  }

  async resolvePortPath() {
    const configured = this.#config.port;
    if (configured && configured !== "auto") return configured;
    const ports = await this.listPorts();
    this.#logPorts(ports);
    const best = ports.filter((p) => p.score > 0).sort((a, b) => b.score - a.score)[0];
    if (!best) {
      const seen = ports.length ? ports.map(describePort).join(", ") : "none";
      throw new DeviceError(
        `No Element IV found. Check the USB cable and that it shows in Device Manager as a USB Serial Device. Ports seen: ${seen}.`,
        "NOT_FOUND",
      );
    }
    return best.path;
  }

  async #ensureOpen() {
    if (this.#port?.isOpen) return this.#port;
    if (this.#opening) return this.#opening;
    this.#opening = this.#open().finally(() => {
      this.#opening = null;
    });
    return this.#opening;
  }

  /**
   * Windows keeps a COM port's DCB between opens, and node-serialport leaves a few
   * fields as it finds them (DSR sensitivity, DSR/CTS handshaking). Any of those left
   * on by another program silently discards incoming bytes, so log the state and reset
   * it with `mode` before opening. Web Serial in Chrome resets these itself.
   */
  async #normalizeWindowsPort(path, baudRate) {
    if (process.platform !== "win32") return;
    const shell = process.env.ComSpec || "cmd.exe";
    const oneLine = (t) => t.replace(/\s+/g, " ").trim();
    if (!this.#modeLogged) {
      // Only for the log, and only once: it costs a process start on every (re)open otherwise.
      this.#modeLogged = true;
      const before = await run(shell, ["/d", "/c", `mode ${path}`]);
      this.#logger.info?.(`mode ${path} (before): ${oneLine(before.stdout || before.stderr || String(before.err?.message ?? ""))}`);
    }
    const args = `mode ${path}: baud=${baudRate} parity=n data=8 stop=1 to=off xon=off odsr=off octs=off dtr=on rts=on idsr=off`;
    const after = await run(shell, ["/d", "/c", args]);
    if (after.err) this.#logger.debug?.(`mode ${path} (set) failed: ${oneLine(after.stderr || after.stdout || after.err.message)}`);
    else this.#logger.debug?.(`mode ${path} (after): ${oneLine(after.stdout)}`);
  }

  async #open() {
    // Opening while our own previous handle is still being closed would report "busy".
    await this.#closing;
    if (this.#port) {
      await this.#closeOf(this.#port);
      this.#port = null;
    }
    const SerialPort = await this.#getSerialPort();
    const path = await this.resolvePortPath();
    const baudRate = this.#config.baudRate;
    await this.#normalizeWindowsPort(path, baudRate);
    const port = new SerialPort({ path, baudRate, autoOpen: false });
    this.#framer = new JsonFramer(
      (obj) => this.#onObject(obj),
      (err, text) => {
        this.#logger.warn?.(`Element IV: unusable reply (${err.message}): ${text.slice(0, 300)}`);
        // Commands go out one at a time, so it was the answer to the one that is waiting.
        if (this.#pending.size === 1 && !this.#flushing) {
          const [waiting] = this.#pending.values();
          this.#settle(waiting.id, new DeviceError(`The answer to ${waiting.action} was garbled.`, "BAD_REPLY"));
        }
      },
    );
    this.#decoder = new TextDecoder("utf-8");
    port.on("data", (chunk) => {
      this.#rawBytes += chunk.length;
      this.#logger.debug?.(`Element IV ⇐ ${chunk.length} B ${printable(chunk)}`);
      this.#framer.push(this.#decoder.decode(chunk, { stream: true }));
    });
    port.on("error", (err) => this.#logger.warn?.(`Element IV: serial error on ${path}: ${err?.message ?? err}`));
    port.on("close", () => {
      const unexpected = this.#port === port; // close() forgets the port first
      if (unexpected) this.#port = null;
      for (const entry of [...this.#pending.values()]) {
        if (entry.port === port) this.#settle(entry.id, new DeviceError("The COM port closed.", "CLOSED"));
      }
      if (unexpected) {
        this.#logger.info?.(`Element IV: ${path} closed`);
        this.emit("disconnected", path);
      }
    });
    await new Promise((resolve, reject) => {
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        reject(new DeviceError(`${path} does not open.`, "OPEN_FAILED"));
      }, OPEN_TIMEOUT_MS);
      port.open((err) => {
        clearTimeout(timer);
        if (late && !err) port.close(() => {}); // nobody is waiting for it any more
        else if (err) reject(classifyOpenError(err, path));
        else resolve();
      });
    });
    this.#port = port;
    this.#portPath = path;
    this.#portBaud = baudRate;
    // Web Serial (which JDS Labs Core uses) raises both DTR and RTS on open; some CDC
    // firmware stays silent until it sees them, so do the same explicitly.
    await this.#setSignals(port);
    await sleep(50);
    this.#logger.info?.(`Element IV: opened ${path} @ ${baudRate} baud, terminator ${JSON.stringify(this.#config.terminator)}`);
    await this.#flushDeviceBuffer(port);
    if (!port.isOpen) throw new DeviceError(`${path} closed while connecting.`, "CLOSED");
    this.#connections++;
    this.emit("connected", path);
    this.#touchIdle();
    return port;
  }

  /**
   * The firmware keeps unterminated bytes from earlier sessions in its receive buffer and
   * would answer the first of those instead of our first command. A bare terminator makes
   * it parse and drop that leftover; whatever it answers is ignored.
   */
  async #flushDeviceBuffer(port, term = this.#config.terminator, rounds = 2) {
    if (!term || !port?.isOpen) return;
    this.#flushing = true;
    try {
      // The firmware answers one buffered object per terminator (and, depending on the
      // version, may keep the rest), so repeat while it keeps answering. A bare terminator
      // adds nothing to its buffer, which is why this catches up where re-sending cannot.
      for (let round = 0; round < rounds; round++) {
        const before = this.#rawBytes;
        if (!(await this.#write(port, term))) break;
        await sleep(150);
        if (this.#rawBytes === before) break;
        this.#logger.debug?.(`Element IV: flushed ${this.#rawBytes - before} leftover byte(s) from the device buffer`);
      }
    } finally {
      this.#flushing = false;
    }
  }

  /**
   * Writes and resolves with whether the driver took the bytes. node-serialport parks a write
   * to a port that has closed until the port is opened again, which never happens here (every
   * open makes a new port object), so the port closing has to end the wait as well.
   */
  #write(port, data) {
    if (!port.isOpen) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok) => {
        clearTimeout(timer);
        port.off("close", failed);
        resolve(ok);
      };
      const failed = () => done(false);
      const timer = setTimeout(failed, DRIVER_TIMEOUT_MS);
      port.once("close", failed);
      port.write(data, (err) => done(!err));
    });
  }

  /** Resolves when a port that is going away has finished closing (or the driver takes too long over it). */
  #closeOf(port) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, DRIVER_TIMEOUT_MS);
      port.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async #setSignals(port) {
    if (typeof port.set !== "function") return;
    await new Promise((resolve) =>
      port.set({ dtr: true, rts: true, brk: false }, (err) => {
        if (err) this.#logger.warn?.(`Element IV: could not set DTR/RTS: ${err?.message ?? err}`);
        resolve();
      }),
    );
  }

  async #setBaud(baudRate) {
    const port = this.#port;
    if (!port?.isOpen) throw new DeviceError("Port is not open.", "CLOSED");
    if (this.#portBaud === baudRate) return;
    await new Promise((resolve, reject) => port.update({ baudRate }, (err) => (err ? reject(err) : resolve())));
    this.#portBaud = baudRate;
    await this.#setSignals(port);
    await sleep(50);
  }

  async close() {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    const port = this.#port;
    if (!port) return this.#closing;
    this.#port = null;
    this.#closing = new Promise((resolve) => {
      const timer = setTimeout(resolve, DRIVER_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      try {
        port.close(done);
      } catch {
        done();
      }
    });
    return this.#closing;
  }

  /** Gives the port back right away if nothing is using it and it is not meant to stay open. */
  async release() {
    if (this.#queued === 0 && this.#pending.size === 0 && !this.#probing && Number(this.#config.idleCloseMs) > 0) await this.close();
  }

  #touchIdle() {
    clearTimeout(this.#idleTimer);
    this.#idleTimer = null;
    const ms = Number(this.#config.idleCloseMs) || 0;
    if (ms <= 0 || !this.#port) return;
    this.#idleTimer = setTimeout(() => {
      if (this.#queued === 0 && this.#pending.size === 0 && !this.#probing) {
        this.#logger.debug?.("Element IV: releasing COM port (idle)");
        this.close().catch(() => {});
      } else {
        this.#touchIdle();
      }
    }, ms);
    this.#idleTimer.unref?.();
  }

  /** Ends the wait for a reply: with the reply, or with an error, which then says which command it was and how many replies there had been when it was sent. */
  #settle(id, outcome) {
    const entry = this.#pending.get(id);
    if (!entry) return;
    this.#pending.delete(id);
    clearTimeout(entry.timer);
    if (outcome instanceof Error) entry.reject(Object.assign(outcome, { commId: id, repliesBefore: entry.repliesBefore }));
    else entry.resolve(outcome);
  }

  #onObject(obj) {
    this.#logger.debug?.(`Element IV ← ${JSON.stringify(obj)}`);
    // The firmware echoes CommID on every reply it could parse, so match strictly on it.
    // Anything without a matching CommID (stray/late replies) is logged and dropped.
    const id = obj?.CommID;
    let entry = id !== undefined ? this.#pending.get(String(id)) : undefined;
    if (!entry && id === undefined) {
      // Commands sent without a CommID (Core-style) get replies without one: pair by order.
      const waiting = [...this.#pending.values()].filter((e) => e.anyReply);
      if (waiting.length === 1) entry = waiting[0];
    }
    this.#replies++;
    if (!entry) {
      if (this.#flushing) {
        if (id !== undefined && id === this.#salvage?.id) this.#salvage.reply = obj;
        else this.#logger.debug?.(`Element IV: discarded leftover reply while flushing: ${JSON.stringify(obj)}`);
        return;
      }
      const late = typeof id === "string" && /^sd-\d+$/.test(id);
      this.#logger.warn?.(`Element IV: ${late ? "late reply to an earlier command (it was parsed when a later terminator arrived)" : "unexpected reply"}: ${JSON.stringify(obj)}`);
      // The firmware answers one buffered object per terminator, so this reply was spent
      // on something left in its buffer and the command in flight is still waiting in there.
      // End the wait now (the caller drains the buffer) instead of sitting out the timeout.
      if (this.#pending.size === 1) {
        const [stale] = this.#pending.values();
        this.#settle(stale.id, new DeviceError(`The Element IV answered an earlier command instead of ${stale.action}.`, "OUT_OF_STEP"));
      }
      return;
    }
    this.#settle(entry.id, obj);
  }

  /**
   * Sends one command and returns the parsed reply. Commands are queued and
   * spaced COMMAND_SPACING_MS apart. `Product` and `CommID` are added for you.
   * Throws DeviceError when the device replies with "Status": false.
   */
  async send(command) {
    this.#queued++;
    const run = () => this.#transact(command);
    const p = this.#chain.then(run, run);
    this.#chain = p.catch(() => {});
    try {
      return await p;
    } finally {
      this.#queued--;
      this.#touchIdle();
    }
  }

  async #transact(command) {
    // A reply spent on a leftover command (OUT_OF_STEP, or a timeout during which the
    // device did answer something) means the device has a backlog: drain it with bare
    // terminators. Our own command may be part of that backlog, in which case draining runs
    // it; its answer is caught by CommID, and the command is sent again only when the buffer
    // ran dry without it. Re-sending blindly would apply a volume step twice.
    let repeated = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return this.#checked(await this.#exchange(command), command);
      } catch (err) {
        // Exchanges are serialized, so any object parsed since this command was sent is a
        // reply the device produced in response to our bytes. "Since" is by count: the answer
        // before this command and the command itself can fall into the same millisecond, and a
        // step whose own answer is then lost would be taken for stuck, and sent a second time.
        const outOfStep = err?.code === "OUT_OF_STEP" || (err?.code === "TIMEOUT" && this.#replies > err.repliesBefore);
        if (outOfStep && attempt < 2) {
          this.#logger.info?.(`Element IV: reply was for an earlier command; draining the device buffer for ${command.Action}`);
          const answer = await this.#drainFor(err.commId);
          if (answer) return this.#checked(answer, command);
          // Without a CommID, or with the port gone, there is no telling whether a volume step ran.
          if (command.Action === "UpdateVolume" && (!this.#config.commId || !this.#port?.isOpen)) throw err;
          continue;
        }
        if ((err?.code === "CLOSED" || err?.code === "WRITE_FAILED" || err?.code === "BAD_REPLY") && !repeated && command.Action !== "UpdateVolume") {
          // The handle had gone stale (sleep, re-plug) or the answer was garbled. Repeat, once,
          // on a new connection if need be. Not for UpdateVolume: it is relative, so the
          // caller has to look at the level first.
          repeated = true;
          this.#logger.info?.(`Element IV: ${err.message} Repeating ${command.Action}.`);
          continue;
        }
        // Garbage from a device that has never made sense is as good as silence: see the probe.
        if (err?.code !== "TIMEOUT" && !(err?.code === "BAD_REPLY" && !this.#everReplied)) throw err;
        // Silence from a device that has answered before: start the next command on a fresh connection.
        if (this.#everReplied) await this.close();
        if (!this.#everReplied && !this.#probing && Date.now() - this.#lastProbeAt > PROBE_MIN_INTERVAL_MS) {
          if (await this.#probe()) {
            return this.#checked(await this.#exchange(command), command);
          }
        }
        throw err;
      }
    }
  }

  /** Drains the device's buffer; resolves with the reply to command `id` if it was still in there, else null. */
  async #drainFor(id) {
    this.#salvage = { id, reply: null };
    try {
      await this.#flushDeviceBuffer(this.#port, this.#config.terminator, 8);
      return this.#salvage.reply;
    } finally {
      this.#salvage = null;
    }
  }

  #checked(res, command) {
    this.#everReplied = true;
    this.emit("answered");
    if (res?.Status === false) {
      throw new DeviceError(`The Element IV rejected ${command.Action}: ${JSON.stringify(res)}`, "REJECTED", res);
    }
    return res;
  }

  /** One write + one matched reply, with the given framing. No probing, no Status check. */
  async #exchange(command, { timeoutMs = this.#timeoutMs, terminator = this.#config.terminator, raw = null, commId = this.#config.commId } = {}) {
    let port = await this.#ensureOpen();
    const sinceLast = Date.now() - this.#lastWrite;
    if (sinceLast < COMMAND_SPACING_MS) {
      await sleep(COMMAND_SPACING_MS - sinceLast);
      port = await this.#ensureOpen(); // the port can vanish during the wait; nothing is sent yet, so just reopen
    }
    const id = `sd-${++this.#seq}`;
    let text;
    if (raw !== null) {
      text = raw + terminator;
    } else if (commId) {
      text = JSON.stringify({ Product: PRODUCT, ...command, CommID: id }) + terminator;
    } else {
      text = JSON.stringify({ "Format Output": true, ...command, Product: PRODUCT }) + terminator;
    }
    const anyReply = raw !== null || !commId;

    // One promise covers the whole exchange: reply, timeout, failed write and closed port all
    // end it through #settle. (Waiting for the write and the reply separately leaves the second
    // one without a listener when the first fails, and an unhandled rejection ends the process.)
    const rawBefore = this.#rawBytes;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const seen = this.#rawBytes - rawBefore;
        this.#settle(id, new DeviceError(`No reply from the Element IV within ${timeoutMs} ms (${command.Action}); ${seen} byte(s) received meanwhile.`, "TIMEOUT"));
      }, timeoutMs);
      this.#pending.set(id, { id, port, resolve, reject, timer, repliesBefore: this.#replies, action: command.Action, anyReply });
    });

    this.#logger.debug?.(`Element IV → ${JSON.stringify(text)}`);
    this.#lastWrite = Date.now();
    port.write(text, (err) => {
      if (err) this.#settle(id, new DeviceError(`Could not write to ${this.#portPath}: ${err.message}`, "WRITE_FAILED"));
      else this.#lastWrite = Date.now();
    });
    return reply;
  }

  /**
   * Runs when the device never answers. Re-toggles DTR/RTS, then tries the framing
   * variants at the current speed (our payload with each terminator, then the exact
   * bytes Core sends), then the other common speeds. The first combination that gets
   * an answer becomes the configuration and a "probe" event ({ state: "found", ... })
   * is emitted so it can be persisted.
   */
  async #probe() {
    this.#probing = true;
    this.#lastProbeAt = Date.now();
    const startBaud = this.#config.baudRate;
    const startTerm = this.#config.terminator;
    const startCommId = this.#config.commId;
    const getVolume = { Action: "GetVolume", OutputMode: "Headphone" };

    const attempts = [];
    for (const term of TERMINATORS) {
      if (term !== startTerm || !startCommId) attempts.push({ baud: startBaud, term, commId: true, label: "ours" });
    }
    for (const term of ["\n", "", "\r\n"]) {
      attempts.push({ baud: startBaud, term, raw: CORE_STYLE_GET_VOLUME, commId: false, label: "Core-style" });
    }
    // Core always opens with Describe; maybe the firmware wants that first.
    attempts.push({ baud: startBaud, term: "\n", raw: CORE_STYLE_DESCRIBE, commId: false, label: "Core-style Describe" });
    for (const baud of BAUD_RATES) {
      if (baud !== startBaud) attempts.push({ baud, term: "\n", commId: true, label: "ours" });
    }

    this.#logger.warn?.(`Element IV: no reply on ${this.#portPath}; probing ${attempts.length} framing/speed variants…`);
    this.emit("probe", { state: "start" });
    try {
      // Some CDC firmware only "connects" on a DTR edge: drop the lines and raise them again.
      if (this.#port && typeof this.#port.set === "function") {
        await new Promise((r) => this.#port.set({ dtr: false, rts: false }, () => r()));
        await sleep(150);
        await this.#setSignals(this.#port);
        await sleep(150);
      }
      let currentBaud = startBaud;
      for (const a of attempts) {
        if (a.baud !== currentBaud) {
          try {
            await this.#setBaud(a.baud);
            currentBaud = a.baud;
          } catch (err) {
            this.#logger.warn?.(`Element IV: probe cannot set ${a.baud} baud: ${err?.message ?? err}`);
            continue;
          }
        }
        const before = this.#rawBytes;
        const opts = { timeoutMs: PROBE_TIMEOUT_MS, terminator: a.term, raw: a.raw ?? null, commId: a.commId };
        const succeed = (res) => {
          this.#config = { ...this.#config, baudRate: a.baud, terminator: a.term, commId: a.commId };
          this.#everReplied = true;
          this.#logger.info?.(
            `Element IV: probe succeeded (${a.label}, ${a.baud} baud, terminator ${JSON.stringify(a.term)}, CommID ${a.commId ? "on" : "off"}): ${JSON.stringify(res)}`,
          );
          this.emit("probe", { state: "found", baudRate: a.baud, terminator: a.term, commId: a.commId });
          return true;
        };
        let answered = false;
        try {
          return succeed(await this.#exchange(getVolume, opts));
        } catch (err) {
          if (err?.code === "OUT_OF_STEP") answered = true;
          else if (err?.code === "TIMEOUT") answered = this.#replies > err.repliesBefore;
          else if (err?.code !== "BAD_REPLY") throw err; // (garbage: not this variant)
        }
        if (answered) {
          // The device answered something (an earlier command that had been sitting in its buffer
          // until this terminator arrived). That proves the framing: drain the rest of its backlog
          // with bare terminators, then confirm with a clean exchange.
          this.#logger.info?.(`Element IV: terminator ${JSON.stringify(a.term)} made the device flush its buffer; confirming…`);
          for (let i = 0; i < 2; i++) {
            await this.#flushDeviceBuffer(this.#port, a.term, 8);
            try {
              return succeed(await this.#exchange(getVolume, opts));
            } catch (err2) {
              if (err2?.code === "OUT_OF_STEP") continue;
              if (err2?.code !== "TIMEOUT" && err2?.code !== "BAD_REPLY") throw err2;
              break;
            }
          }
        }
        this.#logger.debug?.(`Element IV: probe ${a.label} / ${a.baud} baud / ${JSON.stringify(a.term)}: no reply (${this.#rawBytes - before} B received)`);
      }
      // Nothing worked: go back to the configured speed so later attempts are consistent,
      // and clear what the probe itself left in the device's buffer.
      try {
        await this.#setBaud(startBaud);
        if (this.#port?.isOpen) await this.#flushDeviceBuffer(this.#port);
      } catch {}
      this.#logger.error?.(
        `Element IV: the device on ${this.#portPath} did not answer any variant. Check that JDS Labs Core can still talk to it (if Core also fails, power-cycle the Element IV and update its firmware to 2.1.3 or newer).`,
      );
      this.emit("probe", { state: "none" });
      return false;
    } finally {
      this.#probing = false;
      this.#touchIdle();
    }
  }

  // ---- Convenience wrappers --------------------------------------------------

  /** The level in a reply. A reply without one must not turn into NaN: no ceiling check holds against NaN. */
  #levelIn(res, action) {
    const level = typeof res?.Volume === "number" || typeof res?.Volume === "string" ? Number(res.Volume) : NaN;
    if (!Number.isFinite(level)) throw new DeviceError(`${action} came back without a volume: ${JSON.stringify(res)}`, "BAD_REPLY", res);
    return level;
  }

  async getVolume(mode = "Headphone") {
    return this.#levelIn(await this.send({ Action: "GetVolume", OutputMode: normalizeMode(mode) }), "GetVolume");
  }

  /** Applies a relative change (dB). Rounded to 0.5 dB steps and clamped to ±10 dB. */
  async updateVolume(mode, delta) {
    const d = clampDelta(delta);
    if (d === 0) return this.getVolume(mode);
    return this.#levelIn(await this.send({ Action: "UpdateVolume", OutputMode: normalizeMode(mode), Delta: d }), "UpdateVolume");
  }

  /**
   * Walks the volume to an absolute target in ≤10 dB steps. The target is clamped to
   * [MIN_VOLUME_DB, ceiling]; the default ceiling is 0 dB (top of low gain). `from` is the
   * current level if the caller has just read it; `onStep` is called with every level the
   * device confirms on the way.
   */
  async setVolume(mode, target, { ceiling = LOW_GAIN_MAX_DB, from, onStep = () => {} } = {}) {
    const goal = Math.max(MIN_VOLUME_DB, Math.min(Math.min(ceiling, MAX_VOLUME_DB), roundHalf(Number(target))));
    if (!Number.isFinite(goal)) throw new DeviceError(`Invalid target volume: ${target}`, "BAD_TARGET");
    let vol = from ?? (await this.getVolume(mode));
    onStep(vol);
    for (let i = 0; i < 30 && Math.abs(goal - vol) >= 0.5; i++) {
      const next = await this.updateVolume(mode, goal - vol);
      if (next === vol) break; // hit a limit the device enforces
      vol = next;
      onStep(vol);
    }
    return vol;
  }

  async listProfiles() {
    const res = await this.send({ Action: "ListProfiles" });
    return Array.isArray(res.Profiles) ? res.Profiles : [];
  }

  async activateProfile(id) {
    return this.send({ Action: "ActivateProfile", ProfileID: Number(id) });
  }

  async describe() {
    return this.send({ Action: "Describe" });
  }

  /**
   * Applies a Configuration patch. `update` stores it permanently; `audition` applies it
   * without writing to the device's flash (good for things toggled many times a day).
   */
  async applySettings(configuration, method = "update") {
    if (method !== "update" && method !== "audition") throw new DeviceError(`Unknown settings method ${method}`, "BAD_METHOD");
    // JDS Labs' protocol doc spells these "update" / "audition", but the firmware is
    // case-sensitive and answers "Invalid action requested" to that; Core itself sends
    // "Update" / "Audition" (with "Format Output": true), so that is what we send.
    const Action = method === "update" ? "Update" : "Audition";
    return this.send({ "Format Output": true, Action, Configuration: configuration });
  }
}
