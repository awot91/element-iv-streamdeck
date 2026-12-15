// A few facts that have to outlive the plugin's process: the output offset each output had
// before it was muted, the LED mode to come back to, the names of the EQ profiles, and what
// the self-test found out about this firmware.
//
// They are kept twice, because each place fails in a way the other does not:
//   - state.json in the plugin folder, replaced atomically. set() resolves once it is there,
//     so a fact can be made safe before the amp is changed. Installing a new version of the
//     plugin replaces that folder, and the file with it. Windows can refuse the replacing for
//     a moment; it is then tried again (see REFUSED_FOR_NOW).
//   - the Stream Deck app's settings for this plugin, which survive an update. They are sent
//     to the app, and when the app writes them to disk is the app's business.
// Each copy carries a count of the changes made to it (`rev`); the higher count wins. The
// plugin is the only one to change these facts, but not the only one to write them: the
// app's settings are one object, and a settings panel writes back all of it as it last saw
// it. meet() is how such an older copy is noticed.

import { readFile, rename, writeFile } from "node:fs/promises";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Windows does not let a file be replaced while another program has it open: a virus scanner
// looking at what was just written, a backup, somebody reading it. That is over within
// milliseconds, so a write that is refused for that reason is tried again a few times before
// it counts as failed. All of it stays under half a second, because a key press is waiting
// for set() (a mute does not go to the amp before its offset is safe).
const REFUSED_FOR_NOW = new Set(["EPERM", "EACCES", "EBUSY"]);
export const RETRY_PAUSES_MS = [10, 20, 40, 80, 160];

export class Store {
  /** Called after every change, for the owner to pass `snapshot` on to the app. */
  onChange = null;

  #file;
  #io;
  #pauses;
  #data = {};
  #rev = 0;
  #saving = Promise.resolve();

  /** `io` and `pauses` are for the tests: file operations that can be made to fail, and no waiting. */
  constructor(file, { io = { readFile, rename, writeFile }, pauses = RETRY_PAUSES_MS } = {}) {
    this.#file = file;
    this.#io = io;
    this.#pauses = pauses;
  }

  async load() {
    try {
      const { rev, ...data } = JSON.parse(await this.#io.readFile(this.#file, "utf8"));
      this.#data = data;
      // A file from before there was a count is one change ahead of having nothing.
      this.#rev = Number.isInteger(rev) ? rev : Object.keys(data).length ? 1 : 0;
    } catch {
      // first run, a new folder after an update, or a damaged file: start empty
    }
    return this;
  }

  get(key, fallback) {
    return this.#data[key] ?? fallback;
  }

  /** Everything, with its count: the form in which it is stored in both places. */
  get snapshot() {
    return structuredClone({ rev: this.#rev, ...this.#data });
  }

  /** Remembers a value; resolves once it is on disk. An unchanged value is not written again. */
  set(key, value) {
    if (JSON.stringify(this.#data[key]) === JSON.stringify(value)) return this.#saving;
    this.#data[key] = value;
    this.#rev++;
    const saved = this.#write();
    this.onChange?.();
    return saved;
  }

  /**
   * Compares with the app's copy. "theirs": it was newer and has been taken over (the plugin
   * folder is new). "ours": it is behind or missing and should be sent. "same" otherwise.
   */
  meet(copy) {
    const theirs = isObject(copy) && Number.isInteger(copy.rev) ? copy.rev : 0;
    if (theirs > this.#rev) {
      const { rev, ...data } = structuredClone(copy);
      this.#data = data;
      this.#rev = rev;
      this.#write().catch(() => {}); // it stays in the app's settings either way
      return "theirs";
    }
    return theirs < this.#rev ? "ours" : "same";
  }

  /** Resolves when everything so far is in the file. */
  written() {
    return this.#saving;
  }

  #write() {
    const text = JSON.stringify(this.snapshot, null, 2);
    const tmp = `${this.#file}.tmp`;
    const save = async () => {
      for (let tries = 0; ; tries++) {
        try {
          await this.#io.writeFile(tmp, text);
          return await this.#io.rename(tmp, this.#file);
        } catch (err) {
          // Refused because somebody has the file open: once more, a little later. Anything
          // else (no such folder, disk full) would fail the same way again.
          if (!REFUSED_FOR_NOW.has(err?.code) || tries >= this.#pauses.length) throw err;
          await new Promise((r) => setTimeout(r, this.#pauses[tries]));
        }
      }
    };
    this.#saving = this.#saving.then(save, save);
    return this.#saving;
  }
}
