import { runPorted, type Dispatch } from "./wire.ts";

/** Node source: Slice A and Slice C. The handlers load only after the settings opt in. */
async function load(): Promise<Dispatch> {
  const a = await import("./slice-a.ts");
  const c = await import("./slice-c.ts");
  const first = new Set<string>(a.SLICE_A_COMMANDS);
  return (command, argv, ctx) =>
    first.has(command)
      ? a.dispatchSliceA(command, argv, ctx)
      : c.dispatchSliceC(command, argv, ctx);
}

export const runNodePorted = (argv: readonly string[]): Promise<number | undefined> =>
  runPorted(argv, { native: false, node: true, load });
