// Reads the Stream Deck app's own profile files to find the backgrounds the user set
// there (Stream Deck → right-click the touch strip / key area → Set Background), so a
// dial or key can show the same picture the app would show underneath it.
//
// Layout on disk (Stream Deck 7.x):
//   <StreamDeck>/ProfilesV3/<id>.sdProfile/manifest.json
//       Device.UUID, Pages.Current, Backgrounds.{Encoder,Keypad} (relative to the profile folder)
//   <StreamDeck>/ProfilesV3/<id>.sdProfile/Profiles/<page>/manifest.json
//       Controllers[].Type "Encoder"|"Keypad", .Background (relative to the page folder),
//       .Actions["col,row"] → the action (keypad) or { Actions: [action] } (encoder)
// The plugin folder itself lives at <StreamDeck>/Plugins/<plugin>, which is how we find it.

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const SCAN_MAX_AGE_MS = 2000;
let scan = { at: 0, root: null, profiles: [] };

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

export function streamDeckDir(pluginDir) {
  return path.resolve(pluginDir, "..", "..");
}

/** All profiles with their pages (cached for a couple of seconds; the files are small). */
export async function scanProfiles(pluginDir) {
  const root = path.join(streamDeckDir(pluginDir), "ProfilesV3");
  if (scan.root === root && Date.now() - scan.at < SCAN_MAX_AGE_MS) return scan.profiles;
  const profiles = [];
  for (const entry of await readdir(root).catch(() => [])) {
    if (!entry.toLowerCase().endsWith(".sdprofile")) continue;
    const dir = path.join(root, entry);
    const manifest = await readJson(path.join(dir, "manifest.json"));
    if (!manifest) continue;
    const pages = [];
    for (const p of await readdir(path.join(dir, "Profiles")).catch(() => [])) {
      const pageDir = path.join(dir, "Profiles", p);
      const pm = await readJson(path.join(pageDir, "manifest.json"));
      if (pm) pages.push({ id: p.toLowerCase(), dir: pageDir, manifest: pm });
    }
    profiles.push({ dir, manifest, pages });
  }
  scan = { at: Date.now(), root, profiles };
  return profiles;
}

function controllerOf(page, type) {
  return (page.manifest.Controllers ?? []).find((c) => c?.Type === type) ?? null;
}

function actionsAt(controller, column, row) {
  const slot = controller?.Actions?.[`${column},${row}`];
  if (!slot) return [];
  return Array.isArray(slot.Actions) ? slot.Actions : [slot];
}

/**
 * The background file the app has for this slot, or null when none is set.
 * `controller` is "Encoder" (touch strip) or "Keypad" (keys).
 */
export async function appBackgroundFile({ pluginDir, controller, actionUuid, column, row = 0, deviceId, settings }) {
  const profiles = await scanProfiles(pluginDir);
  const settingsJson = settings ? JSON.stringify(settings) : null;
  const ranked = [...profiles].sort((a, b) => (b.manifest?.Device?.UUID === deviceId) - (a.manifest?.Device?.UUID === deviceId));
  let best = null; // { score, profile, page }
  for (const profile of ranked) {
    const current = String(profile.manifest?.Pages?.Current ?? "").toLowerCase();
    for (const page of profile.pages) {
      const ctrl = controllerOf(page, controller);
      const here = actionsAt(ctrl, column, row).filter((a) => a?.UUID === actionUuid);
      if (here.length === 0) continue;
      // The instance being drawn is identified best by its own settings (the app stores
      // them verbatim); the profile's "current page" breaks ties, since it is written lazily.
      let score = 1;
      if (settingsJson && here.some((a) => JSON.stringify(a.Settings ?? {}) === settingsJson)) score += 4;
      if (page.id === current) score += 2;
      if (profile.manifest?.Device?.UUID === deviceId) score += 1;
      if (!best || score > best.score) best = { score, profile, page };
    }
  }
  if (!best) {
    // The page may not be written yet (a slot just filled): fall back to the current page
    // of the profile for this device.
    const profile = ranked[0];
    if (!profile) return null;
    const current = String(profile.manifest?.Pages?.Current ?? "").toLowerCase();
    best = { score: 0, profile, page: profile.pages.find((p) => p.id === current) ?? null };
  }
  const ctrl = best.page ? controllerOf(best.page, controller) : null;
  if (ctrl?.Background) return path.join(best.page.dir, ctrl.Background);
  const deviceWide = best.profile.manifest?.Backgrounds?.[controller];
  return deviceWide ? path.join(best.profile.dir, deviceWide) : null;
}
