import { dispatchAndWait } from "../dispatcher.ts";
import { delivered, runPorted, type Dispatch, type Follow, type WireOptions } from "./wire.ts";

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

/** `review-round` tries the real Node ports first; any `Defer` falls back silently to `followRound`. */
const round: Follow = async (argv, ctx) => {
  const { parseReviewRound } = await import("../commands/shared/namespace.ts");
  const { nodeRoundPorts, runReviewRound } = await import("../commands/review/entry.ts");
  const { Defer } = await import("../commands/review/report-text.ts");
  const parsed = parseReviewRound(["review-round", ...argv], { cwd: ctx.cwd, home: ctx.env.HOME });
  if (parsed.status === "ok") {
    const out: string[] = [];
    const warn = (l: string) => {
      try {
        ctx.stderr(`${l}\n`);
      } catch {
        /* stderr failure loses only the note */
      }
    };
    try {
      const opts = { env: ctx.env, cwd: ctx.cwd, print: (l: string) => out.push(`${l}\n`), warn };
      const rc = runReviewRound(parsed.namespace, nodeRoundPorts(parsed.namespace, opts));
      const text = out.join("");
      if (text !== "") {
        if (ctx.stdout !== undefined) ctx.stdout(text);
        else delivered(Buffer.from(text));
      }
      return rc;
    } catch (error) {
      if (!(error instanceof Defer)) throw error;
    }
  }
  const { followRound } = await import("../commands/review/follow-round.ts");
  return followRound(argv, ctx, (all) => dispatchAndWait([...all]));
};
const follow = new Map([["review-round", round]]);

/** `more` is for a caller that replays a call with its own environment, streams and Python. */
export const runNodePorted = (
  argv: readonly string[],
  more?: Partial<WireOptions>,
): Promise<number | undefined> =>
  runPorted(argv, { native: false, node: true, load, follow, ...more });
