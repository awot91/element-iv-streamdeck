// The "Keep the Element in UAC2" option: with it on, a Describe that shows UAC Mode =
// Auto makes the plugin write UAC2 to the device, once per connection. Run with
//   cd com.awot.element-iv.sdPlugin && ELEMENT_IV_NO_CONNECT=1 node ../test/uac.mjs
// (from the plugin folder: the Stream Deck SDK reads manifest.json from the working directory)
import assert from "node:assert/strict";

process.env.ELEMENT_IV_NO_CONNECT = "1";
const { device, state, applyGlobalSettings, getConfig } = await import("../com.awot.element-iv.sdPlugin/bin/plugin.js");

let uacMode = "Auto";
let elements = ["Auto", "UAC2", "Set UAC1"];
const writes = [];
let connections = 1;
Object.defineProperty(device, "connections", { get: () => connections, configurable: true });
device.describe = async () => ({
  Status: true,
  Firmware: "2.4.0",
  Configuration: {
    General: { "Output Mode": { Elements: ["RCA", "Headphone"], Current: "RCA" }, "UAC Mode": { Elements: elements, Current: uacMode } },
  },
});
device.applySettings = async (configuration, method) => {
  writes.push({ configuration, method });
  const v = configuration?.General?.["UAC Mode"];
  if (v !== undefined) uacMode = v;
  return { Status: true };
};
const settle = () => new Promise((r) => setTimeout(r, 20));

// Off by default: a Describe showing Auto changes nothing.
applyGlobalSettings({});
await getConfig(true);
await settle();
assert.equal(writes.length, 0);
assert.equal(uacMode, "Auto");
process.stdout.write(`${"ok  option off: UAC mode left on Auto"}\n`);

// Switched on: the next Describe pins UAC2 with an Update (written to flash, so it sticks).
applyGlobalSettings({ pinUac2: true });
await settle();
assert.deepEqual(writes, [{ configuration: { General: { "UAC Mode": "UAC2" } }, method: "update" }]);
assert.equal(uacMode, "UAC2");
process.stdout.write(`${"ok  option on: Auto → UAC2 via Update"}\n`);

// Already UAC2: nothing more is written, however often Describe runs.
await getConfig(true);
await getConfig(true);
await settle();
assert.equal(writes.length, 1);
process.stdout.write(`${"ok  already UAC2: no further writes"}\n`);

// A device that stays on Auto is asked once per connection, not on every Describe.
device.applySettings = async (configuration, method) => {
  writes.push({ configuration, method });
  return { Status: true }; // pretends to accept but keeps Auto
};
uacMode = "Auto";
state.uacPinTried = undefined;
await getConfig(true);
await settle();
await getConfig(true);
await settle();
assert.equal(writes.length, 2);
connections++;
await getConfig(true);
await settle();
assert.equal(writes.length, 3);
process.stdout.write(`${"ok  a device that keeps Auto is asked once per connection"}\n`);

// Old firmware (no Auto option) is never touched.
elements = ["UAC1", "UAC2"];
uacMode = "UAC2";
state.uacPinTried = undefined;
await getConfig(true);
await settle();
assert.equal(writes.length, 3);
process.stdout.write(`${"ok  firmware without Auto: untouched"}\n`);

process.stdout.write(`${"all checks passed"}\n`);
process.exit(0);
