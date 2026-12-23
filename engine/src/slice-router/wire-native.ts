import { runPorted, type Dispatch } from "./wire.ts";

/**
 * Native binary: Slice A and all of Slice C (`slice-c-native.ts` re-exports `slice-c.ts`).
 * Commands outside those slices run the Python bridge.
 */
async function load(): Promise<Dispatch> {
  const a = await import("./slice-a.ts");
  const c = await import("./slice-c-native.ts");
  return (command, argv, ctx) => {
    if (a.isSliceA(command)) return a.dispatchSliceA(command, argv, ctx);
    const version = process.env.AO_BUILD_ENGINE_VERSION;
    return c.isSliceCNative(command)
      ? c.dispatchSliceCNative(command, argv, {
          ...ctx,
          ...(version !== undefined && version !== "" ? { skillVersion: version } : {}),
        })
      : { status: "defer", reason: "not carried by the native binary" };
  };
}

export const runNativePorted = (argv: readonly string[]): Promise<number | undefined> =>
  runPorted(argv, { native: true, node: false, load });
