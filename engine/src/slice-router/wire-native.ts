import process from "node:process";

import type { SelectCapture } from "../commands/ops/discover.ts";
import { followRound } from "../commands/review/follow-round.ts";
import { dispatchAndWait } from "../dispatcher.ts";
import { applyDiscoveryBridge } from "./bridge-discovery.ts";
import { holdingIdentity } from "./identity-holds.ts";
import { NODE_SLICES } from "./router.ts";
import { prefixedSelect } from "./wire-select.ts";
import { runPorted, type Dispatch, type Follow } from "./wire.ts";

/**
 * Native binary: Slice A, native Slice B via `slice-b-native.ts`, and all of Slice C
 * (`slice-c-native.ts` re-exports `slice-c.ts`). Commands outside those slices run the Python bridge.
 */
async function load(_command?: string): Promise<Dispatch> {
  const a = await import("./slice-a.ts");
  const b = await import("./slice-b-native.ts");
  const c = await import("./slice-c-native.ts");
  return holdingIdentity((command, argv, ctx, policyHarness) => {
    if (a.isSliceA(command)) return a.dispatchSliceA(command, argv, ctx, policyHarness);
    if (b.isSliceBNative(command, argv)) return b.dispatchSliceBNative(command, argv, ctx);
    return c.isSliceCNative(command)
      ? c.dispatchSliceCNative(command, argv, ctx)
      : { status: "defer", reason: "not carried by the native binary" };
  });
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
    prefixedSelect,
    selectCapture,
    ...(process.env.AO_ALLOW_PYTHON === "0"
      ? { allowPython: false, defaultEngine: "ts" as const }
      : {}),
  });
