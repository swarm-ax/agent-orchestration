import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { isThreadId, lexical, parseArgs, pathFlag } from "./args.ts";
import { healthNote } from "./health.ts";
import {
  legacySnapshot,
  planFile,
  plansDir,
  plansEntries,
  requireQuietHost,
  safePath,
  type BoardEnv,
} from "./sandbox.ts";

const VALUED = ["--mine", "--plans-dir", "--publish"];
const SWITCHES = ["--nudge", "--all"];
const PATHS = ["--plans-dir", "--publish"];
const CONVERSATIONS = ".conversations.tick.json";

/**
 * `orch.py board` on a host with no assets or ledger: the argument refusals, the fixed "no plans
 * folder" report and the fixed report of a plans folder that holds no plan, snapshot or
 * conversation state. Everything that reads or writes state (plans, JSON, publish, models, the
 * owner's locks and version acknowledgement, forge or ledger reconciliation) defers. A successful
 * report adds one stderr note on the native engine install when a health record exists.
 */
export function runBoardCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const result = decide(argv, env);
  if (result.kind !== "handled" || result.exitCode !== 0) return result;
  return {
    kind: "handled",
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr + healthNote(env.env ?? process.env),
  };
}

function decide(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseArgs(argv, VALUED, SWITCHES, PATHS);
  if (parsed.positionals.length > 0) deferNow("positional needs argparse");
  const flag = pathFlag(parsed, "--plans-dir");
  const pdir = plansDir(env, flag);
  requireQuietHost(env, pdir);
  if (parsed.flags.has("--all")) return handled(1, [action("pass --models with --all")]);
  const mine = parsed.flags.get("--mine");
  if (typeof mine === "string" && !isThreadId(mine))
    return handled(1, [action("pass a valid owner conversation ID with --mine")]);
  const publish = pathFlag(parsed, "--publish");
  if (publish !== undefined) {
    if (!parsed.flags.has("--nudge")) return deferNow("board publish writes a file");
    return handled(1, ["error: 1 problem(s); action: run --nudge separately from --publish"]);
  }
  const names = plansEntries(pdir);
  const summary = "board: 0 plan(s), 0 item(s), 0 need the owner";
  if (names === undefined)
    return handled(0, [summary, `ok: no plans folder at ${safePath(env, pdir)}; pass --plans-dir`]);
  if (parsed.flags.has("--mine")) return deferNow("owner locks and version file need Python");
  if (lexical.test(flag ?? "")) return deferNow("path form needs Python");
  if (names.some((name) => planFile(name) || legacySnapshot(name) || name === CONVERSATIONS))
    return deferNow("plans folder holds plans, snapshots or conversation state");
  return handled(0, [summary, "ok: 0 item(s) across 0 plan(s); none needs the owner"]);
}
