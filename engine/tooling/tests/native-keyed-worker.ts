// Keep testing the dormant native implementation (crash, replay, durability and
// locking) until #3565 removes containment. No shipped flag can turn it off.
import { registerHooks } from "node:module";

export const nativeWorker = "--import=" + import.meta.url;
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/src/rpc-keyed-guard.ts")) return loaded;
    const source = String(loaded.source);
    const native = source.replace("const deferKeyed = true", "const deferKeyed = false");
    if (native === source) throw new Error("Remove the #3565 native worker fixture");
    return { ...loaded, source: native };
  },
});
