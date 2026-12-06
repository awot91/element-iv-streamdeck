// Self-test: learn how this firmware wants settings written.
//
// JDS Labs' doc shows `update`/`audition` with plain values but does not say whether
// a patch may contain just one leaf, nor whether `audition` works outside EQ bands.
// Runs once (the plugin caches the result); every change is reverted.

import { buildPatch, currentValue, deepEqual, outputModeOf, stripToCurrents } from "./settings.js";

/**
 * JDS Labs' doc shows `update`/`audition` with plain values but does not say whether
 * a patch may contain just one leaf, nor whether `audition` works outside EQ bands.
 * Runs once (results cached in capabilities.json); every change is reverted.
 */
export async function runSelfTest(device, { log = console, muteOffset = -127.5 } = {}) {
  const MUTE_OFFSET_DB = muteOffset;
  const results = { testedAt: new Date().toISOString(), firmware: null, steps: [] };
  const step = (name, ok, detail) => {
    results.steps.push({ name, ok, detail });
    log.info(`self-test: ${name}: ${ok ? "OK" : "FAILED"}${detail ? ` (${detail})` : ""}`);
  };
  const tryApply = async (patch, method) => {
    try {
      return { ok: true, res: await device.applySettings(patch, method) };
    } catch (err) {
      return { ok: false, err: err?.message ?? String(err) };
    }
  };

  const d0 = await device.describe();
  results.firmware = d0?.Firmware ?? null;
  let cfg = d0.Configuration;
  const uiBefore = stripToCurrents(cfg.UI);
  const contrast = currentValue(cfg, ["UI", "Screen Contrast"]);

  // 1. Can a patch contain only one leaf, and are siblings untouched?
  let partial = null;
  let valueForm = "bare";
  for (const form of ["bare", "current"]) {
    const r = await tryApply(buildPatch(cfg, ["UI", "Screen Contrast"], contrast, { partialUpdates: true, valueForm: form }), "update");
    if (!r.ok) {
      step(`partial update (${form} value)`, false, r.err);
      continue;
    }
    cfg = (await device.describe()).Configuration;
    const same = deepEqual(stripToCurrents(cfg.UI), uiBefore);
    step(`partial update (${form} value)`, same, same ? "siblings untouched" : "siblings changed");
    if (same) {
      partial = true;
      valueForm = form;
      break;
    }
    // Siblings changed: put them back with a full-group write.
    await tryApply(buildPatch(cfg, ["UI", "Screen Contrast"], contrast, { partialUpdates: false, valueForm: form }), "update");
    cfg = (await device.describe()).Configuration;
  }
  if (partial === null) {
    const r = await tryApply(buildPatch(cfg, ["UI", "Screen Contrast"], contrast, { partialUpdates: false, valueForm: "bare" }), "update");
    step("full-group update", r.ok, r.ok ? "" : r.err);
    partial = false;
  }
  const caps = { partialUpdates: partial, valueForm };

  // 2. Does `audition` apply a non-EQ setting (Output Offset = the mute)?
  const mode = outputModeOf(cfg) ?? "Headphone";
  const offPath = ["DSP", mode, "Output Offset", "Offset"];
  const offBefore = currentValue(cfg, offPath);
  let audition = false;
  if (offBefore !== undefined) {
    const r = await tryApply(buildPatch(cfg, offPath, MUTE_OFFSET_DB, caps), "audition");
    if (r.ok) {
      cfg = (await device.describe()).Configuration;
      const applied = Number(currentValue(cfg, offPath)) === MUTE_OFFSET_DB;
      const back = await tryApply(buildPatch(cfg, offPath, offBefore, caps), "audition");
      cfg = (await device.describe()).Configuration;
      const restored = Number(currentValue(cfg, offPath)) === Number(offBefore);
      audition = applied && back.ok && restored;
      step("audition Output Offset (mute)", audition, `applied=${applied} restored=${restored}`);
    } else {
      step("audition Output Offset (mute)", false, r.err);
    }
    if (Number(currentValue(cfg, offPath)) !== Number(offBefore)) {
      await tryApply(buildPatch(cfg, offPath, offBefore, caps), "update");
      cfg = (await device.describe()).Configuration;
      step("restore Output Offset via update", Number(currentValue(cfg, offPath)) === Number(offBefore));
    }
  } else {
    step("audition Output Offset (mute)", false, "Output Offset not in Describe");
  }

  // The output switch itself is not exercised here: it is the same write as step 1 on
  // another group, and flipping outputs blind could put sound on headphones at full level.
  const outputSwitch = "untested";

  results.caps = { ...caps, audition, outputSwitch };
  if (results.steps.every((s) => !s.ok)) {
    // Nothing was accepted, so nothing was learned: keep Core's own conventions (partial
    // patches, bare values, Audition for temporary changes) rather than the fallbacks.
    log.warn("self-test: the device accepted no settings write at all; keeping default conventions");
    results.caps = { partialUpdates: true, valueForm: "bare", audition: true, outputSwitch };
  }
  results.configuration = cfg;
  return results;
}
