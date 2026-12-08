// Stands in for the `serialport` package inside the plugin process (see hook.mjs).
//
// Only the operating-system binding is replaced: the stream class, with its real open /
// write / disconnect behaviour, is the one the plugin ships with. The binding forwards
// every call to the simulated USB bus in the test process (sim-element.mjs).

import net from "node:net";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(path.join(process.env.RIG_PLUGIN_DIR, "bin", "plugin.js"));
const { SerialPortStream } = require("@serialport/stream");

const ports = new Map(); // handle → BridgePort
const calls = new Map(); // id → { resolve, reject }
let nextId = 1;

const socket = net.connect(Number(process.env.RIG_BUS_PORT), "127.0.0.1");
socket.setEncoding("utf8");
socket.on("error", () => {});
socket.unref();
let buf = "";
socket.on("data", (d) => {
  buf += d;
  for (let i; (i = buf.indexOf("\n")) !== -1; buf = buf.slice(i + 1)) {
    const msg = JSON.parse(buf.slice(0, i));
    if (msg.ev === "data") ports.get(msg.handle)?.feed(Buffer.from(msg.data, "base64"));
    else if (msg.ev === "gone") ports.get(msg.handle)?.gone(msg.readFails);
    else {
      const c = calls.get(msg.id);
      calls.delete(msg.id);
      if (msg.error) c?.reject(new Error(msg.error));
      else c?.resolve(msg);
    }
  }
});

function call(op, args = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    calls.set(id, { resolve, reject });
    socket.write(JSON.stringify({ id, op, ...args }) + "\n");
  });
}

class BridgePort {
  isOpen = true;
  #buf = Buffer.alloc(0);
  #waiting = null;
  #dead = null;

  constructor(handle, openOptions) {
    this.handle = handle;
    this.openOptions = openOptions;
    ports.set(handle, this);
  }

  feed(chunk) {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    this.#waiting?.resolve();
    this.#waiting = null;
  }

  gone(readFails) {
    this.#dead = new Error("Reading from COM port (ReadIOCompletion): Operation aborted");
    if (!readFails) return;
    this.#waiting?.reject(this.#dead);
    this.#waiting = null;
  }

  async read(buffer, offset, length) {
    if (!this.isOpen) throw new Error("Port is not open");
    while (this.#buf.length === 0) await new Promise((resolve, reject) => (this.#waiting = { resolve, reject }));
    const n = Math.min(length, this.#buf.length);
    this.#buf.copy(buffer, offset, 0, n);
    this.#buf = this.#buf.subarray(n);
    return { bytesRead: n, buffer };
  }

  async write(data) {
    if (!this.isOpen) throw new Error("Port is not open");
    if (this.#dead) throw new Error("Writing to COM port (GetOverlappedResult): Unknown error code 433");
    await call("write", { handle: this.handle, data: data.toString("base64") });
  }

  async close() {
    if (!this.isOpen) throw new Error("Port is not open");
    this.isOpen = false;
    ports.delete(this.handle);
    this.#waiting?.reject(Object.assign(new Error("Canceled"), { canceled: true }));
    this.#waiting = null;
    await call("close", { handle: this.handle });
  }

  async set() {}
  async get() { return { cts: true, dsr: true, dcd: true }; }
  async getBaudRate() { return { baudRate: this.openOptions.baudRate }; }
  async flush() {}
  async drain() {}
  async update(options) { this.openOptions.baudRate = options.baudRate; }
}

const Binding = {
  list: async () => (await call("list")).ports,
  open: async (options) => new BridgePort((await call("open", { path: options.path, baudRate: options.baudRate })).handle, { ...options }),
};

export class SerialPort extends SerialPortStream {
  static list = Binding.list;
  static binding = Binding;
  constructor(options, openCallback) {
    super({ binding: Binding, ...options }, openCallback);
  }
}
