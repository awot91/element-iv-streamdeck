// Flight recorder for the protocol layer's log.
//
// Logging every byte is what makes a "No reply" explainable, but with the display sync on it
// writes megabytes an hour. So the wire messages go to a short list in memory instead, and
// only when something fails does that list go to the log, in front of the error. The
// "Detailed log" option writes everything as it happens.

const stamp = () => new Date().toISOString().slice(11, 23);

export class FlightRecorder {
  verbose = false;
  #log;
  #lines = [];
  #size;
  #minGapMs;
  #lastDump = -Infinity;

  constructor(log, { size = 40, minGapMs = 30_000 } = {}) {
    this.#log = log;
    this.#size = size;
    this.#minGapMs = minGapMs;
  }

  debug(text) {
    if (this.verbose) {
      this.#log.debug(text);
      return;
    }
    this.#lines.push(`${stamp()} ${text.length > 400 ? `${text.slice(0, 400)}… (${text.length} characters)` : text}`);
    if (this.#lines.length > this.#size) this.#lines.shift();
  }

  info(text) {
    this.#log.info(text);
  }

  warn(text) {
    this.#log.warn(text);
  }

  error(text) {
    this.#log.error(text);
  }

  /** Writes what led up to a failure to the log; at most once every half minute. */
  dump() {
    if (this.#lines.length === 0 || Date.now() - this.#lastDump < this.#minGapMs) return;
    this.#lastDump = Date.now();
    this.#log.info(`the last ${this.#lines.length} messages to and from the device:\n    ${this.#lines.join("\n    ")}`);
    this.#lines = [];
  }
}
