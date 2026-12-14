// How the amp was set before Mode keys were pressed, so that a second press of a Mode key can
// go back to it.
//
// What is kept is only what modes have changed since. It is recorded when a mode is pressed
// from a setup that no row of modes led to. Going from one mode to the next adds what the next
// one changes and replaces nothing: the earliest value is the one from before, and that is
// where a second press goes, however many modes came between.
//
// Nothing in here talks to the amp or the deck. A "setup" is everything a mode can change, as
// it is at one moment:
//   { output, input, led, outputs: { Headphone: { profileId, level, loudness, crossfeed }, RCA: { … } } }
// (led, loudness and crossfeed are true for on; a level nobody has asked the amp for is null.)
// A "home" has the same shape with only the changed parts in it, and two things about the mode
// that was set last: `via`, its settings, and `own`, { output, level }, the level it put its
// own in place of (if it has one and did). The parts of a mode are what ModeKey.parts() makes
// of a key's settings: { input, output, profileId, target, switches: [{ name, on }] }.
//
// The levels in a home are limits, not goals. What is remembered can be many modes old, and a
// level is the one setting that can startle, so the way back leaves no output louder than it
// was before the modes and turns one up in two cases only (ModeKey's #goBack in plugin.js).

export const OUTPUTS = ["Headphone", "RCA"];

const has = (value) => value !== undefined && value !== null;

/** A mode that is a level and nothing else. Its level is all there is to tell whether it is in use. */
export const setsOnlyALevel = (parts) => parts.target !== null && !parts.input && !parts.output && parts.profileId === null && parts.switches.length === 0;

/**
 * Whether the amp is set the way a mode sets it. The level does not count: that is the dial's
 * business, and a mode stays lit while it is turned. The one exception is a mode that sets
 * nothing but a level, which is in use while the live output is at that level.
 */
export function inUse(parts, setup) {
  if (!setup || !OUTPUTS.includes(setup.output)) return false;
  if (setsOnlyALevel(parts)) {
    const level = setup.outputs[setup.output].level;
    return has(level) && Math.abs(level - parts.target) < 0.25;
  }
  const checks = [];
  if (parts.input) checks.push(setup.input === parts.input);
  if (parts.output) checks.push(setup.output === parts.output);
  // A profile belongs to one output, and is in use while it is that output's active one.
  if (parts.profileId !== null) checks.push(OUTPUTS.some((output) => has(setup.outputs[output].profileId) && String(setup.outputs[output].profileId) === String(parts.profileId)));
  // Loudness and crossfeed are per output: the one the mode switches to, else the live one.
  const to = parts.output ?? setup.output;
  for (const { name, on } of parts.switches) checks.push((name === "led" ? setup.led : setup.outputs[to][name]) === on);
  return checks.length > 0 && checks.every(Boolean);
}

/** Nothing was changed, so there is nothing to go back to. */
export function isEmptyHome(home) {
  if (!home) return true;
  return !has(home.output) && !has(home.input) && !has(home.led) && OUTPUTS.every((output) => Object.values(home.outputs?.[output] ?? {}).every((value) => !has(value)));
}

/**
 * Whether a second press of a mode leads back: there is something to go back to, and nobody
 * has set anything by hand since the last mode. `partsOf` turns the remembered settings of
 * that mode into its parts.
 */
export const isAlive = (home, setup, partsOf) => !isEmptyHome(home) && Boolean(home.via) && inUse(partsOf(home.via), setup);

/**
 * Whether a press of a mode goes back instead of setting it: there is something to go back
 * to, the mode is in use, and a press would find nothing to set.
 *
 * A level is the one thing a mode in use can still have to set, because the level does not
 * count for being in use. Day and Night that differ in nothing but their level are both lit at
 * once, and a press of Night has to turn it down, not go back. So a mode with a level leads
 * back only while the output is at that level. The exception is the mode that was set last:
 * where its level has been turned to since is the dial's business, and a second press of it
 * goes back from wherever that is.
 */
export function leadsBack(parts, home, setup, partsOf) {
  if (!isAlive(home, setup, partsOf) || !inUse(parts, setup)) return false;
  if (parts.target === null || sameParts(parts, partsOf(home.via))) return true;
  const level = setup.outputs[setup.output].level;
  return has(level) && Math.abs(level - parts.target) < 0.25;
}

/** Two modes that set the same things, whatever their keys look like. */
const sameParts = (a, b) =>
  a.input === b.input &&
  a.output === b.output &&
  String(a.profileId) === String(b.profileId) &&
  a.target === b.target &&
  a.switches.length === b.switches.length &&
  a.switches.every((one) => b.switches.some((other) => other.name === one.name && other.on === one.on));

/**
 * `home` with what a mode has changed added to it: from how things were `before` it to how
 * they are `after` it. What is already in there stays, because it is older, and so it is from
 * before. `via` are the settings of the mode, and `hasLevel` says whether a level is among
 * them: only then is a level that changed one that the mode put its own in place of (`own`).
 * That is about this mode alone, so the next mode replaces it.
 */
export function addChanges(home, before, after, via, hasLevel = false) {
  const old = home ?? {};
  const live = after.output;
  const [was, now] = [before.outputs[live]?.level, after.outputs[live]?.level];
  const switched = after.output !== before.output;
  const keep = (was, changed, then) => (has(was) ? was : changed && has(then) ? then : undefined);
  const outputs = {};
  for (const output of OUTPUTS) {
    const [o, b, a] = [old.outputs?.[output] ?? {}, before.outputs[output], after.outputs[output]];
    // The output that was live and no longer is: its level has not changed and is kept all
    // the same. It is the loudest this output may be when it comes back.
    const left = switched && before.output === output;
    outputs[output] = clean({
      profileId: keep(o.profileId, String(a.profileId) !== String(b.profileId), b.profileId),
      level: keep(o.level, left || (has(a.level) && a.level !== b.level), b.level),
      loudness: keep(o.loudness, a.loudness !== b.loudness, b.loudness),
      crossfeed: keep(o.crossfeed, a.crossfeed !== b.crossfeed, b.crossfeed),
    });
  }
  return clean({
    output: keep(old.output, switched, before.output),
    input: keep(old.input, after.input !== before.input, before.input),
    led: keep(old.led, after.led !== before.led, before.led),
    outputs,
    via,
    own: hasLevel && has(was) && has(now) && now !== was ? { output: live, level: was } : undefined,
  });
}

/** Without the keys that hold nothing, so that what is stored says only what there is to say. */
function clean(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}
