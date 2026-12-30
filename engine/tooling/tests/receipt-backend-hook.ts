// Loaded only in the CLI under test. rpc-idempotency.ts still calls `fileFlock`; this gives it the
// store that AO_IDEMPOTENCY_BACKEND names, as the call site will once it uses `receiptBackend`.
import { registerHooks } from "node:module";

const shim = new URL("./receipt-backend-shim.ts", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "./idempotency-store.ts" &&
    context.parentURL?.endsWith("/src/rpc-idempotency.ts") === true
      ? { url: shim, shortCircuit: true }
      : next(specifier, context),
});
