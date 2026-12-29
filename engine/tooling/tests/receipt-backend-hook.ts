// Test only. Replace the Node CLI directory writer without changing RPC or production selection.
import { registerHooks } from "node:module";

const shim = new URL("./receipt-backend-shim.ts", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "../idempotency-store.ts" &&
    context.parentURL?.endsWith("/src/slice-router/wire-node.ts") === true
      ? { url: shim, shortCircuit: true }
      : next(specifier, context),
});
