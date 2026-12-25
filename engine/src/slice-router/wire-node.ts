import { dispatchAndWait } from "../dispatcher.ts";
import { applyDiscoveryBridge } from "./bridge-discovery.ts";
import { NODE_SLICES } from "./router.ts";
import { runPorted, type Dispatch, type Follow, type WireOptions } from "./wire.ts";

/** Node source: Slice A, Slice B and Slice C. The handlers load only after the settings opt in. */
async function load(): Promise<Dispatch> {
  const a = await import("./slice-a.ts");
  const b = await import("./slice-b.ts");
  const c = await import("./slice-c.ts");
  const first = new Set<string>(a.SLICE_A_COMMANDS);
  return (command, argv, ctx) => {
    if (first.has(command)) return a.dispatchSliceA(command, argv, ctx);
    return b.isSliceB(command)
      ? b.dispatchSliceB(command, argv, ctx)
      : c.dispatchSliceC(command, argv, ctx);
  };
}

/** Fallback lineage bridge when `review-round` defers to Python (#617). Node only: it needs SQLite. */
const round: Follow = async (argv, ctx, py) => {
  const { followRound } = await import("../commands/review/follow-round.ts");
  return followRound(argv, ctx, (all) => dispatchAndWait([...(py ?? []), ...all]));
};
const follow = new Map([["review-round", round]]);

/** `more` is for a caller that replays a call with its own environment, streams and Python. */
export const runNodePorted = (
  argv: readonly string[],
  more?: Partial<WireOptions>,
): Promise<number | undefined> =>
  runPorted(argv, {
    native: false,
    node: true,
    nodeSlices: NODE_SLICES,
    load,
    follow,
    beforeRun: applyDiscoveryBridge,
    ...more,
  });
