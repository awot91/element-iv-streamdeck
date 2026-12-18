// Writes the Modes page's profile, "profiles/Element IV Modes.streamDeckProfile", from bin/modes-page.js.
//
//   node test/make-profile.mjs [plugin folder]        writes it
//   node test/make-profile.mjs --check [folder]       only compares; exit code 1 on a difference
//
// Elgato documents only one way to make a profile that comes with a plugin: build it in the
// Stream Deck app and export it. This writes what the app exports instead, so the page is in the
// code, but in the app's own layout, as found in real exports made by Stream Deck 7.2 to 7.6
// (Stream Deck + among them). A .streamDeckProfile is a zip of:
//
//   package.json                                                     the app, the device model, the plugins it needs
//   Profiles/<PROFILE-ID>.sdProfile/manifest.json                    name, device model, pages
//   Profiles/<PROFILE-ID>.sdProfile/Profiles/<PAGE-ID>/manifest.json   keys and dials, by "column,row"
//   Profiles/<PROFILE-ID>.sdProfile/Profiles/<PAGE-ID>/Images/         images (none: the plugin draws)
//
// Folder names are the ids in capitals; ids inside manifests are in small letters. The same
// generator (and the same lesson: a layout without package.json and Profiles/ comes in empty)
// is in the LG C6 plugin. The app installs a bundled profile once and keeps it, so a changed
// page needs a new name (its path) and new ids. Every byte is fixed (dates, order, stored
// entries), so --check can compare the file in CI.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));

export const PROFILE_ID = "359edc7a-ead2-48e4-9d67-f8ab373e122d";
export const PAGE_ID = "06476e4e-346e-4c4d-b7ad-a8e950833feb";
const ACTION_IDS = {
  keys: { "0,0": "faab4760-8ec0-4301-a241-c6ed33f19ccc" },
  dials: { "0,0": "08a8325e-4ff5-449d-9360-306215a786a1" },
};
export const PLUS_MODEL = "20GBD9901"; // Stream Deck +
export const NO_PAGE = "00000000-0000-0000-0000-000000000000"; // "Current" in an export: none in particular, so the first
// What the export says made it: the oldest app seen writing this format, older than any the plugin
// will meet in practice (it needs 7.1).
const APP = { AppVersion: "7.2.1.22472", OSType: "Windows", OSVersion: "10.0.26100" };

/** The profile's files, in the app's order: [path, Buffer | null for a folder]. */
export function profileEntries({ name, page, plugin }) {
  const action = (spec, id) => ({
    ActionID: id,
    LinkedTitle: false,
    Name: spec.name,
    Plugin: { Name: plugin.name, UUID: plugin.uuid, Version: plugin.version },
    Resources: null,
    Settings: spec.settings,
    State: 0,
    States: [{}], // the plugin draws its keys and the strip itself
    UUID: spec.action,
  });
  const actions = (group) => Object.fromEntries(Object.entries(page[group]).map(([at, spec]) => [at, action(spec, ACTION_IDS[group][at])]));
  const pkg = {
    AppVersion: APP.AppVersion,
    DeviceModel: PLUS_MODEL,
    DeviceSettings: null,
    FormatVersion: 1,
    OSType: APP.OSType,
    OSVersion: APP.OSVersion,
    RequiredPlugins: [plugin.uuid],
  };
  const top = {
    Device: { Model: PLUS_MODEL, UUID: "" },
    Name: name,
    Pages: { Current: NO_PAGE, Default: PAGE_ID, Pages: [PAGE_ID] },
    Version: "3.0",
  };
  const pageManifest = {
    Controllers: [
      { Actions: actions("keys"), Type: "Keypad" },
      { Actions: actions("dials"), Type: "Encoder" },
    ],
    Icon: "",
    Name: "",
  };
  const root = `Profiles/${PROFILE_ID.toUpperCase()}.sdProfile`;
  const pageDir = `${root}/Profiles/${PAGE_ID.toUpperCase()}`;
  const json = (v) => Buffer.from(JSON.stringify(v), "utf8"); // compact, as the app writes it
  return [
    ["package.json", json(pkg)],
    ["Profiles/", null],
    [`${root}/`, null],
    [`${root}/manifest.json`, json(top)],
    [`${root}/Profiles/`, null],
    [`${pageDir}/`, null],
    [`${pageDir}/Images/`, null],
    [`${pageDir}/manifest.json`, json(pageManifest)],
  ];
}

// ---- A zip with stored (uncompressed) entries and fixed dates ---------------------------------

const DOS_TIME = 0; // 00:00
const DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 18; // 18 Dec 2026

export function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const body = data ?? Buffer.alloc(0);
    const crc = data ? zlib.crc32(body) : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // names in UTF-8
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // made by: MS-DOS attributes, version 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(data ? 0 : 0x10, 38); // a folder has the directory attribute
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** Reads back a zip of stored entries (what zip() writes), by its central directory: name → Buffer. */
export function unzip(buf) {
  const endAt = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endAt < 0) throw new Error("not a zip: no end of central directory");
  const count = buf.readUInt16LE(endAt + 10);
  let at = buf.readUInt32LE(endAt + 16);
  const out = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("bad central directory entry");
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const localAt = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    if (method !== 0) throw new Error(`${name}: compressed entries are not expected here`);
    const dataAt = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28);
    const data = buf.subarray(dataAt, dataAt + size);
    if (zlib.crc32(data) !== crc) throw new Error(`${name}: CRC mismatch`);
    out.set(name, data);
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

/** The profile file for the plugin folder `pluginDir`: its path and its bytes. */
export async function buildProfile(pluginDir) {
  const { MODES_PAGE, MODES_PROFILE, MODES_PROFILE_NAME } = await import(pathToFileURL(path.join(pluginDir, "bin", "modes-page.js")).href);
  const manifest = JSON.parse((await readFile(path.join(pluginDir, "manifest.json"), "utf8")).replace(/^\uFEFF/, ""));
  const plugin = { name: manifest.Name, uuid: manifest.UUID, version: manifest.Version };
  return { file: path.join(pluginDir, `${MODES_PROFILE}.streamDeckProfile`), bytes: zip(profileEntries({ name: MODES_PROFILE_NAME, page: MODES_PAGE, plugin })) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const pluginDir = path.resolve(args.find((a) => !a.startsWith("--")) ?? path.join(here, "..", "com.awot.element-iv.sdPlugin"));
  const { file, bytes } = await buildProfile(pluginDir);
  const name = path.basename(file);
  if (check) {
    const current = await readFile(file).catch(() => null);
    const same = current !== null && Buffer.compare(current, bytes) === 0;
    console.log(same ? `${name} is up to date` : `out of date: ${name}; run: node test/make-profile.mjs`);
    process.exitCode = same ? 0 : 1;
  } else {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
    console.log(`wrote ${name} (${bytes.length} bytes)`);
  }
}
