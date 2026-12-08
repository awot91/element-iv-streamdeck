// A few facts that have to survive a restart of the plugin: the output offset each output had
// before it was muted, the LED mode to come back to, the names of the EQ profiles. One small
// JSON file in the plugin folder, replaced atomically.

import { readFile, rename, writeFile } from "node:fs/promises";

export class Store {
  #file;
  #data = {};
  #saving = Promise.resolve();

  constructor(file) {
    this.#file = file;
  }

  async load() {
    try {
      const data = JSON.parse(await readFile(this.#file, "utf8"));
      if (data !== null && typeof data === "object" && !Array.isArray(data)) this.#data = data;
    } catch {
      // first run, or a damaged file: start empty
    }
    return this;
  }

  get(key, fallback) {
    return this.#data[key] ?? fallback;
  }

  /** Remembers a value; resolves once it is on disk. An unchanged value is not written again. */
  set(key, value) {
    if (JSON.stringify(this.#data[key]) === JSON.stringify(value)) return this.#saving;
    this.#data[key] = value;
    const text = JSON.stringify(this.#data, null, 2);
    const save = async () => {
      const tmp = `${this.#file}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, this.#file);
    };
    this.#saving = this.#saving.then(save, save);
    return this.#saving;
  }
}
