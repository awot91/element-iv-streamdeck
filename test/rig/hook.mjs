// node --import hook.mjs: makes `import("serialport")` in the plugin load the simulated driver.
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";

const fake = new URL("./fake-serialport.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "serialport") return { url: fake, format: "module", shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

// RIG_REFUSE_STATE_WRITES=n: the plugin's own file cannot be replaced the first n times, the way
// Windows refuses that while another program has the file open (a virus scanner, a backup).
let refusals = Number(process.env.RIG_REFUSE_STATE_WRITES ?? 0);
if (refusals > 0) {
  const files = createRequire(import.meta.url)("node:fs/promises");
  const rename = files.rename;
  files.rename = async (from, to) => {
    if (String(to).endsWith("state.json") && refusals-- > 0) {
      throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: "EPERM", errno: -4048, syscall: "rename" });
    }
    return rename(from, to);
  };
  syncBuiltinESMExports(); // so that `import { rename } from "node:fs/promises"` gets it too
}
