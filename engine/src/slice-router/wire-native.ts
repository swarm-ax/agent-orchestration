import { applyDiscoveryBridge } from "./bridge-discovery.ts";
import { runPorted, type Dispatch } from "./wire.ts";

/**
 * Native binary: Slice A, Slice B and all of Slice C (`slice-c-native.ts` re-exports `slice-c.ts`).
 * Commands outside those slices run the Python bridge.
 */
async function load(): Promise<Dispatch> {
  const a = await import("./slice-a.ts");
  const b = await import("./slice-b.ts");
  const c = await import("./slice-c-native.ts");
  return (command, argv, ctx) => {
    if (a.isSliceA(command)) return a.dispatchSliceA(command, argv, ctx);
    if (b.isSliceB(command)) return b.dispatchSliceB(command, argv, ctx);
    return c.isSliceCNative(command)
      ? c.dispatchSliceCNative(command, argv, ctx)
      : { status: "defer", reason: "not carried by the native binary" };
  };
}

export const runNativePorted = (argv: readonly string[]): Promise<number | undefined> =>
  runPorted(argv, { native: true, node: false, load, beforeRun: applyDiscoveryBridge });
