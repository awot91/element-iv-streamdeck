// node --import hook.mjs: makes `import("serialport")` in the plugin load the simulated driver.
import { registerHooks } from "node:module";

const fake = new URL("./fake-serialport.mjs", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "serialport") return { url: fake, format: "module", shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
