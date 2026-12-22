import { runPorted, type Dispatch } from "./wire.ts";

/**
 * Native binary: Slice A only. Slice C has compiler gaps (scriptc SC1090/SC2020, see the slice
 * router README); until each is closed it stays out of the executable, so those commands run the
 * Python bridge.
 */
async function load(): Promise<Dispatch> {
  const { dispatchSliceA } = await import("./slice-a.ts");
  return dispatchSliceA;
}

export const runNativePorted = (argv: readonly string[]): Promise<number | undefined> =>
  runPorted(argv, { native: true, node: false, load });
