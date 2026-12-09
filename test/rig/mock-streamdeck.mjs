// Plays the Stream Deck app for the end-to-end tests: starts the real plugin process the way
// the app does, speaks the plugin WebSocket protocol to it, and records everything it sends.

import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const HOOK = new URL("./hook.mjs", import.meta.url).href; // a URL: Windows paths are not accepted by --import
const DEVICE_ID = "rig-streamdeck-plus";
const NS = "com.awot.element-iv";

const WHITE = "#ffffff", RED = "#ff3b47"; // the strip's text, unmuted and muted

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Windows lets go of a folder a moment after the process that used it has ended.
const REMOVE = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };

export class MockStreamDeck {
  globalSettings = {};
  echoGlobalSettings = false; // whether the plugin's own writes come back to it, as a settings panel's do
  sent = []; // every message from the plugin: { t, event, context, payload }
  stderr = "";
  exit = null; // { code, signal } once the plugin process has ended
  #wss;
  #ws = null;
  #proc = null;
  #port;
  #visible = new Map(); // context → last willAppear message

  /** @param {string} pluginSrc the .sdPlugin folder to test  @param {number} busPort where the simulated USB bus listens */
  constructor(pluginSrc, busPort) {
    this.pluginSrc = path.resolve(pluginSrc);
    this.busPort = busPort;
  }

  async #install() {
    await mkdir(this.pluginDir, { recursive: true });
    for (const item of ["bin", "imgs", "layouts", "ui", "manifest.json", "package.json"]) await cp(path.join(this.pluginSrc, item), path.join(this.pluginDir, item), { recursive: true });
    await symlink(path.join(this.pluginSrc, "node_modules"), path.join(this.pluginDir, "node_modules"), "junction");
  }

  /** What installing an update does: the plugin's folder is replaced, the app keeps its settings for the plugin. */
  async reinstall() {
    await this.kill();
    await rm(this.pluginDir, REMOVE);
    await this.#install();
  }

  async start() {
    const { WebSocketServer } = createRequire(path.join(this.pluginSrc, "bin", "plugin.js"))("ws");
    this.root = await mkdtemp(path.join(os.tmpdir(), "sd-rig-"));
    this.pluginDir = path.join(this.root, "Plugins", `${NS}.sdPlugin`);
    await this.#install();
    this.#wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => this.#wss.once("listening", r));
    this.#port = this.#wss.address().port;
    this.#wss.on("connection", (ws) => {
      this.#ws = ws;
      ws.on("message", (raw) => this.#onMessage(JSON.parse(raw.toString())));
      ws.on("close", () => { if (this.#ws === ws) this.#ws = null; });
    });
  }

  /** Launches the plugin and waits until it has registered. */
  async launch({ env = {}, nodeArgs = [] } = {}) {
    this.exit = null;
    const info = {
      application: { font: "Segoe UI", language: "en", platform: "windows", platformVersion: "11", version: "7.1.0.0" },
      colors: {}, devicePixelRatio: 2,
      devices: [{ id: DEVICE_ID, name: "Stream Deck +", size: { columns: 4, rows: 2 }, type: 7 }],
      plugin: { uuid: NS, version: "0.0.0.0" },
    };
    const from = this.sent.length;
    this.#proc = spawn(process.execPath, ["--import", HOOK, ...nodeArgs, path.join(this.pluginDir, "bin", "plugin.js"), "-port", String(this.#port), "-pluginUUID", "RIG", "-registerEvent", "registerPlugin", "-info", JSON.stringify(info)], {
      cwd: this.pluginDir,
      env: { ...process.env, RIG_PLUGIN_DIR: this.pluginSrc, RIG_BUS_PORT: String(this.busPort), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const proc = this.#proc;
    proc.stderr.on("data", (d) => (this.stderr += d));
    proc.stdout.resume();
    proc.on("exit", (code, signal) => { if (this.#proc === proc) this.exit = { code, signal }; });
    await this.waitFor((m) => m.event === "registerPlugin", 8000, "the plugin to register", from);
    await this.waitFor((m) => m.event === "getGlobalSettings", 8000, "the plugin to ask for its global settings", from);
    this.#emit({ event: "deviceDidConnect", device: DEVICE_ID, deviceInfo: { name: "Stream Deck +", size: { columns: 4, rows: 2 }, type: 7 } });
  }

  async kill() {
    const proc = this.#proc;
    if (!proc || this.exit) return;
    const gone = new Promise((r) => proc.once("exit", r));
    proc.kill("SIGKILL");
    await gone;
  }

  async stop() {
    await this.kill();
    for (const c of this.#wss.clients) c.terminate();
    await new Promise((r) => this.#wss.close(r));
    await rm(this.root, REMOVE);
  }

  get alive() {
    return this.exit === null;
  }

  async logText() {
    return readFile(path.join(this.pluginDir, "logs", `${NS}.0.log`), "utf8").catch(() => "");
  }

  #onMessage(msg) {
    this.sent.push({ t: Date.now(), ...msg });
    if (msg.event === "getGlobalSettings") this.#emit({ event: "didReceiveGlobalSettings", id: msg.id, payload: { settings: this.globalSettings } });
    if (msg.event === "setGlobalSettings") {
      this.globalSettings = msg.payload;
      if (this.echoGlobalSettings) this.#emit({ event: "didReceiveGlobalSettings", payload: { settings: msg.payload } });
    }
  }

  #emit(msg) {
    this.#ws?.send(JSON.stringify(msg));
  }

  // ---- What the user does ------------------------------------------------------

  /** Puts an action on the deck; returns a handle with the gestures for it. */
  show(kind, { settings = {}, column = 0, row = 0, isInMultiAction = false, state = 0, context = `${kind}-${column}-${row}${isInMultiAction ? "-multi" : ""}` } = {}) {
    const controller = kind === "volume" ? "Encoder" : "Keypad";
    const base = { action: `${NS}.${kind}`, context, device: DEVICE_ID };
    const payload = (extra = {}) => ({ controller, settings: handle.settings, resources: {}, ...(isInMultiAction ? { isInMultiAction: true } : { coordinates: { column, row }, isInMultiAction: false }), ...extra });
    const fire = (event, extra) => {
      const t = Date.now();
      this.#emit({ ...base, event, payload: payload(extra) });
      return t;
    };
    const handle = {
      context,
      settings,
      rotate: (ticks, pressed = false) => fire("dialRotate", { ticks, pressed }),
      dialDown: () => fire("dialDown"),
      dialUp: () => fire("dialUp"),
      press: () => { const t = fire("dialDown"); fire("dialUp"); return t; },
      tap: (hold = false) => fire("touchTap", { hold, tapPos: [100, 50] }),
      keyDown: (extra = {}) => { const t = fire("keyDown", { state, ...extra }); fire("keyUp", { state, ...extra }); return t; },
      setSettings: (next) => { handle.settings = next; return fire("didReceiveSettings"); },
      hide: () => { this.#visible.delete(context); return fire("willDisappear"); },
      sent: () => this.sent.filter((m) => m.context === context),
      last: (event) => this.sent.findLast((m) => m.context === context && m.event === event),
    };
    this.#visible.set(context, handle);
    handle.shownAt = fire("willAppear", { state });
    return handle;
  }

  changeGlobalSettings(next) {
    this.globalSettings = next;
    this.#emit({ event: "didReceiveGlobalSettings", payload: { settings: next } });
  }

  wakeUp() {
    this.#emit({ event: "systemDidWakeUp" });
  }

  /** A message from an open settings panel; resolves with the plugin's answer. */
  async askPanel(handle, kind, event) {
    const base = { action: `${NS}.${kind}`, context: handle.context, device: DEVICE_ID };
    this.#emit({ ...base, event: "propertyInspectorDidAppear" });
    const answer = this.waitFor((m) => m.event === "sendToPropertyInspector" && m.payload?.event === event, 6000, `the ${event} answer`);
    this.#emit({ ...base, event: "sendToPlugin", payload: { event } });
    return (await answer).payload;
  }

  // ---- What the deck shows -----------------------------------------------------

  /**
   * The current strip of a dial: every setFeedback so far merged. `look` is "plain" (white text,
   * coloured bar) or "muted" (both lines red, bar grey); any mixture is spelled out.
   */
  strip(handle) {
    const out = {};
    for (const m of handle.sent()) {
      if (m.event !== "setFeedback") continue;
      for (const [k, v] of Object.entries(m.payload)) out[k] = v !== null && typeof v === "object" && typeof out[k] === "object" ? { ...out[k], ...v } : v;
    }
    const text = (v) => (v !== null && typeof v === "object" ? v.value : v);
    const colours = [out.label?.color, out.value?.color];
    const fill = [...new Set((out.indicator?.bar_fill_c ?? "").match(/#[0-9a-f]{6}/g) ?? [])];
    const grey = fill.length === 1 && Math.max(...[1, 3, 5].map((i) => parseInt(fill[0].slice(i, i + 2), 16))) - Math.min(...[1, 3, 5].map((i) => parseInt(fill[0].slice(i, i + 2), 16))) < 16;
    let look = `text ${colours.join(" / ")}, bar ${fill.join(" ")}`;
    if (colours.every((c) => c === WHITE) && fill.length > 1) look = "plain";
    if (colours.every((c) => c === RED) && grey) look = "muted";
    return { label: text(out.label), value: text(out.value), bar: text(out.indicator), look, raw: out };
  }

  keyState(handle) {
    return handle.last("setState")?.payload.state ?? null;
  }

  title(handle) {
    return (handle.last("setTitle")?.payload.title ?? "").trim();
  }

  alerts(handle, since = 0) {
    return handle.sent().filter((m) => m.event === "showAlert" && m.t >= since).length;
  }

  /** Resolves with the first message (from index `from` in `sent`, default: from now on) that satisfies the predicate. */
  async waitFor(predicate, timeoutMs = 5000, what = "a message", from = this.sent.length) {
    const deadline = Date.now() + timeoutMs;
    for (let i = from; ; ) {
      for (; i < this.sent.length; i++) if (predicate(this.sent[i])) return this.sent[i];
      if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
      await sleep(3);
    }
  }

  /** Resolves with how long it took until `check()` returned something truthy; throws on timeout. */
  async until(check, timeoutMs = 5000, what = "the condition") {
    const t0 = Date.now();
    while (!(await check())) {
      if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
      await sleep(3);
    }
    return Date.now() - t0;
  }
}
