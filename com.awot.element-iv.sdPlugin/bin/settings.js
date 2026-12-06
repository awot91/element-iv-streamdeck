// Helpers for the Element IV's settings model.
//
// `Describe` returns a Configuration tree whose leaves look like
//   { "Elements": ["RCA", "Headphone"], "Current": "RCA" }      (a choice)
//   { "Min": -127.5, "Max": 0, "Current": 0 }                    (a number)
// `update` / `audition` take the same tree shape but with plain values at the
// leaves (that is how the protocol doc's examples are written).

/** Placeholder in a path for "the output that is currently active" (DSP settings are per output). */
export const ACTIVE = "<active>";

export function isLeaf(node) {
  return node !== null && typeof node === "object" && "Current" in node && ("Elements" in node || "Min" in node || "Max" in node);
}

/** Replaces ACTIVE with the given output mode. */
export function resolvePath(path, outputMode) {
  return path.map((p) => (p === ACTIVE ? outputMode : p));
}

/** Walks a Configuration tree. Returns undefined when any segment is missing. */
export function getNode(cfg, path) {
  let node = cfg;
  for (const p of path) {
    if (node === null || typeof node !== "object" || !(p in node)) return undefined;
    node = node[p];
  }
  return node;
}

/** The current value at a path (the leaf's Current, or the raw value if it is already plain). */
export function currentValue(cfg, path) {
  const node = getNode(cfg, path);
  if (node === undefined) return undefined;
  return isLeaf(node) ? node.Current : node;
}

/** Allowed choices at a path, or null for numeric settings. */
export function choices(cfg, path) {
  const node = getNode(cfg, path);
  return isLeaf(node) && Array.isArray(node.Elements) ? node.Elements : null;
}

export function outputModeOf(cfg) {
  const v = currentValue(cfg, ["General", "Output Mode"]);
  return v === "Headphone" || v === "RCA" ? v : null;
}

/** Recursively replaces every leaf with its Current value. */
export function stripToCurrents(node) {
  if (isLeaf(node)) return node.Current;
  if (node !== null && typeof node === "object" && !Array.isArray(node)) {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = stripToCurrents(v);
    return out;
  }
  return node;
}

/** {a:{b:{c: value}}} for path [a,b,c]. */
export function nested(path, value) {
  return path.reduceRight((acc, key) => ({ [key]: acc }), value);
}

/** Smallest patch: only the leaf being changed. */
export function leafPatch(path, value, valueForm = "bare") {
  return nested(path, valueForm === "current" ? { Current: value } : value);
}

/**
 * Conservative patch: resends every sibling of the changed leaf with its current value.
 * For a top-level group leaf (General/UI/DAC → key) that is the whole group; for a DSP
 * item field (DSP → mode → item → field) it is the whole item.
 */
export function groupPatch(cfg, path, value, valueForm = "bare") {
  const containerPath = path.slice(0, path[0] === "DSP" ? 3 : 1);
  const container = getNode(cfg, containerPath);
  if (container === undefined) return leafPatch(path, value, valueForm);
  const plain = stripToCurrents(container);
  const rel = path.slice(containerPath.length);
  let cursor = plain;
  for (const key of rel.slice(0, -1)) {
    if (cursor[key] === null || typeof cursor[key] !== "object") cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[rel[rel.length - 1]] = valueForm === "current" ? { Current: value } : value;
  return nested(containerPath, plain);
}

/** Builds the Configuration object for a change, following the capabilities learnt by the self-test. */
export function buildPatch(cfg, path, value, caps = {}) {
  const valueForm = caps.valueForm === "current" ? "current" : "bare";
  return caps.partialUpdates === false ? groupPatch(cfg, path, value, valueForm) : leafPatch(path, value, valueForm);
}

export function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
