// Arithmetic for the volume dial, kept apart from the plugin so it can be tested on its own.
//
// The protocol only knows relative changes (UpdateVolume with a delta), so every step is
// worked out from a level the device has reported, never from where we think it should be.

import { MIN_VOLUME_DB, clampDelta } from "./device.js";

/**
 * The next delta to send for a turn of `want` dB, starting from the reported `level`.
 * Never raises the level above `ceiling`; a level that is already above it (set on the amp
 * itself) is not pulled down either, only turning up does nothing. 0 = nothing to send.
 */
export function nextStep(level, want, ceiling) {
  if (!Number.isFinite(level) || !Number.isFinite(want)) return 0;
  return clampDelta(want > 0 ? Math.min(want, Math.max(0, ceiling - level)) : Math.max(want, MIN_VOLUME_DB - level));
}

/** Where a turn of `want` dB from `level` ends up: what the strip shows before the amp has answered. */
export function preview(level, want, ceiling) {
  if (!Number.isFinite(level)) return level;
  const goal = want > 0 ? Math.max(level, Math.min(level + want, ceiling)) : Math.max(MIN_VOLUME_DB, level + want);
  return level + Math.trunc((goal - level) * 2) / 2;
}

/**
 * The target typed on a Set Volume key or scene, or null when it is not a usable level.
 * Levels this plugin sets on its own are attenuation, so "45" can only mean -45 dB; taking it
 * literally and clamping it to the 0 dB limit would jump to the loudest level there is.
 */
export function parseTarget(text) {
  const n = Number.parseFloat(String(text ?? "").replace(",", ".").replace("−", "-"));
  if (!Number.isFinite(n)) return null;
  const level = -Math.abs(Math.round(n * 2) / 2);
  return level < MIN_VOLUME_DB ? null : level + 0; // + 0: no "-0"
}
