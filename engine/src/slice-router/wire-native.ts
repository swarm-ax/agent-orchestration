import process from "node:process";

import type { SelectCapture } from "../commands/ops/discover.ts";
import { followRound } from "../commands/review/follow-round.ts";
import { dispatchAndWait } from "../dispatcher.ts";
import { refused } from "../idempotency-receipt.ts";
import { BACKEND_ENV, sqliteReceipts, type IdempotencyBackend } from "../idempotency-sqlite.ts";
import { applyDiscoveryBridge } from "./bridge-discovery.ts";
import { holdingIdentity } from "./identity-holds.ts";
import { NODE_SLICES } from "./router.ts";
import { runPorted, type Dispatch, type Follow } from "./wire.ts";

function nativeReceiptBackend(env: NodeJS.ProcessEnv): IdempotencyBackend {
  const name = env[BACKEND_ENV];
  if (name === undefined || name === "sqlite") return sqliteReceipts;
  if (name === "file-flock")
    return env.AO_ALLOW_PYTHON === "0"
      ? () =>
          refused(
            `unset ${BACKEND_ENV} or set it to sqlite and retry: the native binary uses the SQLite receipt store`,
          )
      : () => undefined;
  return () => refused(`set ${BACKEND_ENV} to file-flock or sqlite, or unset it, and retry`);
}

/**
 * Native binary: Slice A, native Slice B via `slice-b-native.ts`, and all of Slice C
 * (`slice-c-native.ts` re-exports `slice-c.ts`). Commands outside those slices run the Python bridge.
 */
async function load(_command?: string, argv: readonly string[] = []): Promise<Dispatch> {
  const a = await import("./slice-a.ts");
  const b = await import("./slice-b-native.ts");
  const c = await import("./slice-c-native.ts");
  const plain: Dispatch = (command, args, ctx, policyHarness) => {
    if (a.isSliceA(command)) return a.dispatchSliceA(command, args, ctx, policyHarness);
    if (b.isSliceBNative(command, args)) return b.dispatchSliceBNative(command, args, ctx);
    return c.isSliceCNative(command)
      ? c.dispatchSliceCNative(command, args, ctx)
      : { status: "defer", reason: "not carried by the native binary" };
  };
  if (!argv.some((arg) => arg.split("=")[0] === "--idempotency-key")) return holdingIdentity(plain);
  const { runKeyed } = await import("./keyed-cli.ts");
  return holdingIdentity(
    (cmd, args, ctx, policyHarness) =>
      runKeyed(cmd, args, plain, ctx, nativeReceiptBackend) ?? plain(cmd, args, ctx, policyHarness),
  );
}

/** Fallback lineage bridge when `review-round` defers to Python (#617). */
const round: Follow = (argv, ctx, py) =>
  followRound(argv, ctx, (all) => dispatchAndWait([...(py ?? []), ...all], true));
const follow = new Map([["review-round", round]]);

export const runNativePorted = (
  argv: readonly string[],
  selectCapture?: SelectCapture,
): Promise<number | undefined> =>
  runPorted(argv, {
    native: true,
    node: false,
    nodeSlices: NODE_SLICES,
    load,
    follow,
    beforeRun: applyDiscoveryBridge,
    selectCapture,
    ...(process.env.AO_ALLOW_PYTHON === "0"
      ? { allowPython: false, defaultEngine: "ts" as const }
      : {}),
  });
