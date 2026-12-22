import { runPorted, type Dispatch } from "./wire.ts";

/**
 * Native binary: Slice A and the part of Slice C that scriptc compiles (`slice-c-native.ts`). The
 * other Slice C commands have compiler gaps (SC1090/SC2020, see the slice router README) and run
 * the Python bridge.
 */
async function load(): Promise<Dispatch> {
  const a = await import("./slice-a.ts");
  const c = await import("./slice-c-native.ts");
  const second = new Set<string>(c.SLICE_C_NATIVE_COMMANDS);
  return (command, argv, ctx) => {
    if (a.isSliceA(command)) return a.dispatchSliceA(command, argv, ctx);
    return second.has(command)
      ? c.dispatchSliceCNative(command, argv, ctx)
      : { status: "defer", reason: "not carried by the native binary" };
  };
}

export const runNativePorted = (argv: readonly string[]): Promise<number | undefined> =>
  runPorted(argv, { native: true, node: false, load });
