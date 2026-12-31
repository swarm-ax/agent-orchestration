import { userInfo } from "node:os";

import type { ProbeAccountIdentity } from "../commands/assets/probe-paths.ts";
import { dispatchAndWait } from "../dispatcher.ts";
import { applyDiscoveryBridge } from "./bridge-discovery.ts";
import { NODE_SLICES } from "./router.ts";
import { SLICE_A_COMMANDS, SLICE_B_COMMANDS, SLICE_C_COMMANDS } from "./slice-commands.ts";
import { runPorted, type Dispatch, type Follow, type WireOptions } from "./wire.ts";

const SLICE_A = new Set<string>(SLICE_A_COMMANDS);
const SLICE_B = new Set<string>(SLICE_B_COMMANDS);
const SLICE_C = new Set<string>(SLICE_C_COMMANDS);

async function slices(command?: string): Promise<Dispatch> {
  if (command !== undefined && SLICE_A.has(command)) {
    const a = await import("./slice-a.ts");
    return (cmd, argv, ctx, policyHarness) => a.dispatchSliceA(cmd, argv, ctx, policyHarness);
  }
  if (command !== undefined && SLICE_B.has(command)) {
    const b = await import("./slice-b.ts");
    return (cmd, argv, ctx) => b.dispatchSliceB(cmd, argv, ctx);
  }
  if (command !== undefined && SLICE_C.has(command)) {
    const c = await import("./slice-c.ts");
    return (cmd, argv, ctx) => c.dispatchSliceC(cmd, argv, ctx);
  }
  const [a, b, c] = await Promise.all([
    import("./slice-a.ts"),
    import("./slice-b.ts"),
    import("./slice-c.ts"),
  ]);
  return (cmd, argv, ctx, policyHarness) => {
    if (SLICE_A.has(cmd)) return a.dispatchSliceA(cmd, argv, ctx, policyHarness);
    return SLICE_B.has(cmd) ? b.dispatchSliceB(cmd, argv, ctx) : c.dispatchSliceC(cmd, argv, ctx);
  };
}

/** Node only: the native compiler cannot pass the receipt lock's descriptor to `flock`. */
async function load(command?: string, argv: readonly string[] = []): Promise<Dispatch> {
  const { holdingIdentity } = await import("./identity-holds.ts");
  const plain = await slices(command);
  if (!argv.some((arg) => arg.split("=")[0] === "--idempotency-key")) return holdingIdentity(plain);
  const { runKeyed } = await import("./keyed-cli.ts");
  return holdingIdentity(
    (cmd, args, ctx, policyHarness) =>
      runKeyed(cmd, args, plain, ctx) ?? plain(cmd, args, ctx, policyHarness),
  );
}

/** Fallback lineage bridge when `review-round` defers to Python (#617). Node only: it needs SQLite. */
const round: Follow = async (argv, ctx, py) => {
  const { followRound } = await import("../commands/review/follow-round.ts");
  return followRound(argv, ctx, (all) => dispatchAndWait([...(py ?? []), ...all]));
};
const follow = new Map([["review-round", round]]);

function localProbeAccount(): ProbeAccountIdentity {
  try {
    const { uid, username, homedir } = userInfo();
    if (uid === process.getuid?.()) return { kind: "known", name: username, home: homedir };
  } catch {
    // No account supplied by the OS for the process's real uid.
  }
  return { kind: "unknown" };
}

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
    ...(more?.env === undefined && more?.cwd === undefined
      ? { probeIdentity: localProbeAccount }
      : {}),
    ...more,
  });
