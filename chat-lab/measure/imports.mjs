// node --import ./chat-lab/measure/imports.mjs ./bin/regent.ts --version
import * as NodeModule from "node:module";
const seen = new Set();
NodeModule.registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (
      !seen.has(result.url) &&
      (specifier === "ink" || specifier === "react" || /\/(main|inbox|line)\.ts$/.test(specifier))
    )
      console.error(context.parentURL?.split("/").slice(-2).join("/") + " → " + specifier);
    seen.add(result.url);
    return result;
  },
});
process.on("exit", () => console.error(seen.size + " resolved modules"));
