import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { isThreadId, parseArgs, pathFlag } from "./args.ts";
import { absent, plansDir, requireQuietHost, safePath, type BoardEnv } from "./sandbox.ts";

const VALUED = ["--mine", "--plans-dir", "--publish"];
const SWITCHES = ["--nudge", "--all"];
const PATHS = ["--plans-dir", "--publish"];

/**
 * `orch.py board` on a host with no assets, plans or ledger: the argument refusals and the fixed
 * "no plans folder" report. Everything that reads or writes state (JSON, publish, models, the
 * version acknowledgement, forge or ledger reconciliation) defers.
 */
export function runBoardCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseArgs(argv, VALUED, SWITCHES, PATHS);
  if (parsed.positionals.length > 0) deferNow("positional needs argparse");
  requireQuietHost(env);
  if (parsed.flags.has("--all")) return handled(1, [action("pass --models with --all")]);
  const mine = parsed.flags.get("--mine");
  if (typeof mine === "string" && !isThreadId(mine))
    return handled(1, [action("pass a valid owner conversation ID with --mine")]);
  const publish = pathFlag(parsed, "--publish");
  if (publish !== undefined) {
    if (!parsed.flags.has("--nudge")) return deferNow("board publish writes a file");
    return handled(1, ["error: 1 problem(s); action: run --nudge separately from --publish"]);
  }
  const pdir = plansDir(env, pathFlag(parsed, "--plans-dir"));
  if (!absent(pdir)) return deferNow("plans directory present or unreadable");
  return handled(0, [
    "board: 0 plan(s), 0 item(s), 0 need the owner",
    `ok: no plans folder at ${safePath(env, pdir)}; pass --plans-dir`,
  ]);
}
