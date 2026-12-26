import type { SelectCapture } from "../commands/ops/discover.ts";
import { applyDiscoveryBridge } from "./bridge-discovery.ts";
import { NODE_SLICES } from "./router.ts";
import { runPorted, type Dispatch } from "./wire.ts";

/**
 * Native binary: Slice A, native Slice B (`scope` via `slice-b-native.ts`), and all of Slice C
 * (`slice-c-native.ts` re-exports `slice-c.ts`). Commands outside those slices run the Python bridge.
 */
async function load(): Promise<Dispatch> {
  const a = await import("./slice-a.ts");
  const b = await import("./slice-b-native.ts");
  const c = await import("./slice-c-native.ts");
  return (command, argv, ctx) => {
    if (a.isSliceA(command)) return a.dispatchSliceA(command, argv, ctx);
    if (b.isSliceBNative(command)) return b.dispatchSliceBNative(command, argv, ctx);
    return c.isSliceCNative(command)
      ? c.dispatchSliceCNative(command, argv, ctx)
      : { status: "defer", reason: "not carried by the native binary" };
  };
}

export const runNativePorted = (
  argv: readonly string[],
  selectCapture?: SelectCapture,
): Promise<number | undefined> =>
  runPorted(argv, {
    native: true,
    node: false,
    nodeSlices: NODE_SLICES,
    load,
    beforeRun: applyDiscoveryBridge,
    selectCapture,
  });
