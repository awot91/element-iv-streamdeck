// What the plugin knows about the amp, and the one queue through which it is changed.
//
// The Element IV answers questions but never reports a change on its own, so everything here
// is a reading with an age. Three rules follow from that:
//   - whoever acts on a reading says how old it may be (the `maxAgeMs` arguments);
//   - operations that take several commands run one after the other (exclusive / operate);
//   - what the user has just asked for is shown at once as a claim *over* the last reading,
//     never written into it, so a failed command needs no undo: the claim goes, the reading stays.
//
// Emits "config", "volume", "profiles", "claim" and "link" when something to draw has changed.

import { EventEmitter } from "node:events";
import { DeviceError } from "./device.js";
import { currentValue, outputModeOf } from "./settings.js";

/** How long a reading counts as current. After that the knob on the amp may have been used. */
export const FRESH_MS = 2500;
/** The same for a level that decides how far to turn up: only what was read in this very operation. */
const JUST_READ_MS = 600;

export const MUTE_OFFSET_DB = -127.5;
export const isMuteOffset = (v) => v !== undefined && v !== null && Number(v) <= MUTE_OFFSET_DB + 0.25;

const OUTPUT_PATH = ["General", "Output Mode"];
const isOutput = (v) => v === "Headphone" || v === "RCA";

// "Cannot talk to the amp", as opposed to "the amp said no".
const LINK_ERRORS = new Set(["NOT_FOUND", "PORT_NOT_FOUND", "PORT_BUSY", "OPEN_FAILED", "NO_SERIALPORT", "TIMEOUT", "CLOSED", "WRITE_FAILED"]);
const GONE = new Set(["NOT_FOUND", "PORT_NOT_FOUND"]);
// A command was sent and its answer never came (or was unusable): it may or may not have run.
const UNANSWERED = new Set(["TIMEOUT", "CLOSED", "WRITE_FAILED", "BAD_REPLY", "OUT_OF_STEP"]);

const RETRY_FIRST_MS = 2000;
const RETRY_GONE_MAX_MS = 8000; // only looks at the list of ports
const RETRY_MAX_MS = 30_000; // opens the port, which another program may be using
const WAKE_SETTLE_MS = 3000; // USB needs a moment after the computer wakes up

/** One user request, shown over the last reading until it is released. The newest request wins. */
class Claim {
  #claims;
  #seq;
  #key = null;
  #changed;

  constructor(claims, seq, changed) {
    this.#claims = claims;
    this.#seq = seq;
    this.#changed = changed;
  }

  show(path, value) {
    const key = path.join("/");
    if (key !== this.#key) {
      this.#drop();
      this.#key = key;
      const entry = this.#claims.get(key);
      if (entry) entry.holders++;
      else this.#claims.set(key, { value, seq: this.#seq, holders: 1 });
    }
    const entry = this.#claims.get(key);
    if (this.#seq >= entry.seq) Object.assign(entry, { value, seq: this.#seq });
    this.#changed();
  }

  #drop() {
    const entry = this.#key === null ? null : this.#claims.get(this.#key);
    if (entry && --entry.holders === 0) this.#claims.delete(this.#key);
    this.#key = null;
  }

  release() {
    if (this.#key === null) return;
    this.#drop();
    this.#changed();
  }
}

export class Amp extends EventEmitter {
  cfg = null; // Configuration of the last Describe
  cfgAt = 0;
  firmware = null;
  output = null; // "Headphone" | "RCA": the live output in the last Describe
  volume = { Headphone: null, RCA: null };
  volumeAt = { Headphone: 0, RCA: 0 };
  profiles = [];
  profilesAt = 0;
  error = null; // why the amp cannot be reached right now, or null

  /** Set by the plugin: what is on the deck, i.e. what refresh() has to read. */
  wanted = () => ({ any: false, volumes: [], profiles: false });

  #log;
  #tail = Promise.resolve(); // the end of the queue
  #cfgInFlight = null;
  #claims = new Map(); // "General/Output Mode" → { value, seq, holders }
  #claimSeq = 0;
  #operatedAt = 0; // when the user last did something, and when that last failed
  #operationFailedAt = 0;
  #answers = 0; // counted, because the last answer and the port closing can share a millisecond
  #retryTimer = null;
  #attempt = 0;
  #refreshTimer = null;
  #refreshMaxAge = Infinity; // what the refresh that timer stands for was asked to be
  #syncTimer = null;
  #syncRun = 0;

  constructor(device, log) {
    super();
    this.device = device;
    this.#log = log;
    device.on("answered", () => this.#answered());
    device.on("disconnected", () => {
      // A stale handle is replaced within a moment by whoever was using it; only a port that
      // stays away is worth showing.
      const answers = this.#answers;
      setTimeout(() => {
        if (this.#answers === answers) this.#failed(new DeviceError("The Element IV was disconnected.", "NOT_FOUND"));
      }, 800).unref?.();
    });
  }

  // ---- One thing at a time -------------------------------------------------------

  /**
   * Runs `fn` when everything queued before it has finished. A key press is several commands
   * (read, turn down, switch, read again) that must not mix with another key's, the dial's or
   * the sync's. Do not wait for exclusive() inside exclusive(): it would wait for itself.
   */
  exclusive(fn) {
    const run = this.#tail.then(fn);
    this.#tail = run.catch(() => {});
    return run;
  }

  /**
   * The same for something the user did. When the user's operation before it has only just
   * found the amp unreachable, it fails with that error at once: five presses do not wait out
   * five timeouts. (A background reading that failed does not count: the command it was
   * waiting for may have been sent before the amp came back.)
   */
  operate(fn) {
    this.#operatedAt = Date.now();
    return this.exclusive(async () => {
      if (this.error && Date.now() - this.#operationFailedAt < 300) throw this.error;
      try {
        return await fn();
      } catch (err) {
        this.#failed(err);
        this.#operationFailedAt = Date.now();
        throw err;
      }
    });
  }

  // ---- Readings --------------------------------------------------------------------

  /** Describe, unless the last one is no older than `maxAgeMs`. */
  async readConfig(maxAgeMs = 0) {
    if (this.cfg && Date.now() - this.cfgAt < maxAgeMs) return this.cfg;
    this.#cfgInFlight ??= this.device
      .describe()
      .then((res) => {
        const cfg = res?.Configuration;
        if (!cfg || typeof cfg !== "object") throw new DeviceError("Describe returned no Configuration", "BAD_REPLY");
        this.cfg = cfg;
        this.cfgAt = Date.now();
        this.firmware = typeof res.Firmware === "string" ? res.Firmware : this.firmware;
        this.output = outputModeOf(cfg) ?? this.output;
        this.emit("config", cfg);
        return cfg;
      })
      .finally(() => {
        this.#cfgInFlight = null;
      });
    return this.#cfgInFlight;
  }

  async readVolume(mode, maxAgeMs = 0) {
    if (this.volume[mode] === null || Date.now() - this.volumeAt[mode] >= maxAgeMs) this.noteVolume(mode, await this.device.getVolume(mode));
    return this.volume[mode];
  }

  async readProfiles(maxAgeMs = 0) {
    if (!this.profilesAt || Date.now() - this.profilesAt >= maxAgeMs) {
      this.profiles = await this.device.listProfiles();
      this.profilesAt = Date.now();
      this.emit("profiles");
    }
    return this.profiles;
  }

  noteVolume(mode, level) {
    this.volume[mode] = level;
    this.volumeAt[mode] = Date.now();
    this.emit("volume");
  }

  /** The output that is live as far as we know (for acting on it). */
  get activeOutput() {
    return this.output ?? "Headphone";
  }

  // ---- What to show ----------------------------------------------------------------

  /** A request the user has just made; show() its expected result, release() it when it is over. */
  claim() {
    return new Claim(this.#claims, ++this.#claimSeq, () => this.emit("claim"));
  }

  /** The value to show for a setting: what was just asked for, else the last reading. */
  shown(path) {
    const claim = this.#claims.get(path.join("/"));
    if (claim) return claim.value;
    return this.cfg ? currentValue(this.cfg, path) : undefined;
  }

  get shownOutput() {
    const v = this.shown(OUTPUT_PATH);
    return isOutput(v) ? v : this.activeOutput;
  }

  muted(mode) {
    return isMuteOffset(this.shown(["DSP", mode, "Output Offset", "Offset"]));
  }

  /** Where claims on the active EQ profile live; there is one active profile per output. */
  profilePath(type) {
    return ["(active profile)", type];
  }

  profileActive(profile) {
    const claim = this.#claims.get(this.profilePath(profile.Type).join("/"));
    return claim ? String(claim.value) === String(profile.ID) : Boolean(profile.Active);
  }

  // ---- Volume ----------------------------------------------------------------------

  /**
   * One relative step, applied exactly once. Resolves with how much of it took effect: when
   * the answer is lost, the level itself tells whether the amp had heard the command.
   */
  async stepVolume(mode, delta) {
    const before = this.volume[mode];
    try {
      this.noteVolume(mode, await this.device.updateVolume(mode, delta));
      return delta;
    } catch (err) {
      if (!UNANSWERED.has(err?.code)) throw err;
      this.#log.warn(`no answer to a ${delta} dB step (${err.code}); reading the level to see whether it ran`);
      this.noteVolume(mode, await this.device.getVolume(mode)); // throws if the amp is really gone
      return this.volume[mode] === before ? 0 : delta;
    }
  }

  /** Walks an output to `target` (≤10 dB at a time, never above `ceiling`); resolves with the level reached. */
  async moveVolume(mode, target, ceiling) {
    const from = await this.readVolume(mode, JUST_READ_MS);
    return this.device.setVolume(mode, target, { ceiling, from, onStep: (level) => this.noteVolume(mode, level) });
  }

  // ---- Keeping up to date ------------------------------------------------------------

  /**
   * Reads whatever the deck shows and is older than `maxAgeMs`. Each reading queues separately
   * so that a key press gets in between.
   */
  async refresh(maxAgeMs = 0) {
    try {
      if (!this.wanted().any) return;
      await this.exclusive(() => this.readConfig(maxAgeMs));
      // The config decides which output is live, so ask what is wanted only now.
      const { volumes, profiles } = this.wanted();
      for (const mode of volumes) await this.exclusive(() => this.readVolume(mode, maxAgeMs));
      if (profiles) await this.exclusive(() => this.readProfiles(maxAgeMs));
    } catch (err) {
      this.#failed(err);
      throw err;
    }
  }

  /**
   * refresh() when nobody has asked for it again for `quietMs`: a page full of keys appearing
   * makes one refresh, not one each. It is as strict as the strictest of the requests.
   */
  refreshSoon(maxAgeMs = 5000, quietMs = 25) {
    this.#refreshMaxAge = Math.min(this.#refreshMaxAge, maxAgeMs);
    clearTimeout(this.#refreshTimer);
    this.#refreshTimer = setTimeout(() => {
      const age = this.#refreshMaxAge;
      this.#refreshMaxAge = Infinity;
      this.refresh(age).catch((err) => {
        if (!LINK_ERRORS.has(err?.code)) this.#log.warn(`refresh: ${err?.message ?? err}`); // the others are logged by #failed
      });
    }, quietMs);
  }

  /** Reads everything again every `seconds` (0 = never). The next round starts after the last one has ended, so a slow amp is not asked faster than it answers. */
  sync(seconds) {
    clearTimeout(this.#syncTimer);
    const run = ++this.#syncRun;
    const ms = seconds * 1000;
    if (!(ms > 0)) return;
    const round = async () => {
      if (!this.error) await this.refresh(ms / 2).catch(() => {}); // while the amp is away, retrying is #retry's job
      if (run === this.#syncRun) this.#syncTimer = setTimeout(round, ms);
    };
    this.#syncTimer = setTimeout(round, ms);
  }

  /** The computer was asleep: the port handle may be dead and every reading is old. */
  async wakeUp() {
    await this.exclusive(() => this.device.close());
    this.cfgAt = this.profilesAt = this.volumeAt.Headphone = this.volumeAt.RCA = 0;
    setTimeout(() => this.refreshSoon(0), WAKE_SETTLE_MS);
  }

  // ---- Losing and finding the amp ------------------------------------------------------

  #answered() {
    this.#answers++;
    if (!this.error) return;
    this.#log.info("the Element IV answers again");
    this.error = null;
    this.#attempt = 0;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.emit("link");
    this.refreshSoon(FRESH_MS); // a lot may have changed while it was away
  }

  #failed(err) {
    if (!LINK_ERRORS.has(err?.code)) return;
    const news = this.error?.code !== err.code;
    this.error = err;
    if (news) {
      this.#log.warn(`cannot reach the Element IV: ${err.message}`);
      this.emit("link");
    }
    this.#scheduleRetry();
  }

  #scheduleRetry() {
    if (this.#retryTimer || this.error?.code === "NO_SERIALPORT") return;
    const longest = GONE.has(this.error?.code) ? RETRY_GONE_MAX_MS : RETRY_MAX_MS;
    const delay = Math.min(longest, RETRY_FIRST_MS * 1.6 ** this.#attempt++);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#retry();
    }, delay);
    this.#retryTimer.unref?.();
  }

  async #retry() {
    if (!this.error || !this.wanted().any) return; // nothing on the deck: the next key to appear asks again
    try {
      // An amp that is switched off shows in the list of ports; no need to open anything.
      if (GONE.has(this.error.code) && !(await this.device.present())) return this.#scheduleRetry();
      await this.refresh(0);
      // Unless somebody is at the deck right now, do not keep Core out any longer than this.
      if (Date.now() - this.#operatedAt > 1500) await this.exclusive(() => this.device.release());
    } catch {
      this.#scheduleRetry();
    }
  }
}
