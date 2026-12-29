import type { IdempotencyBackend } from "../../src/idempotency-receipt.ts";
import { receiptBackend } from "../../src/idempotency-store.ts";

export * from "../../src/idempotency-store.ts";
/** Shadows the exported `fileFlock` for its importer only. */
export const fileFlock: IdempotencyBackend = (...call) => receiptBackend(process.env)(...call);
