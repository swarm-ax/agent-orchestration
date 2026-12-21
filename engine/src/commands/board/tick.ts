import { resolve } from "node:path";

import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { isThreadId, parseArgs, pathArg, pathFlag, type Parsed } from "./args.ts";
import { isEmptyThreads, readJson } from "./read.ts";
import { absent, plansDir, requireQuietHost, type BoardEnv } from "./sandbox.ts";

const VALUED = ["--mine", "--from", "--snapshot", "--plans-dir"];
const SWITCHES = ["--managed"];
const PATHS = ["--snapshot", "--plans-dir"];
const HARNESSES = ["t3", "codex"];
const SNAPSHOT_SUFFIX = ".threads.json";

const refuse = (text: string): SelectionResult => handled(1, [action(text)]);
const failed = (decision: string): SelectionResult =>
  handled(1, ["error: 1 problem(s); action: " + decision]);

/** `tick --snapshot FILE` / `tick --from HARNESS LISTING...`: only an unreadable input is decided here. */
function batch(env: BoardEnv, parsed: Parsed, harness: string | undefined): SelectionResult {
  const pdir = plansDir(env, pathFlag(parsed, "--plans-dir"));
  const input = harness === undefined ? pathFlag(parsed, "--snapshot") : parsed.positionals[0];
  if (harness === "codex" || input === undefined) return deferNow("input adapter needs Python");
  const path = resolve(env.cwd, pathArg(input));
  if (absent(path)) return failed("provide readable conversation snapshot JSON");
  // Plans are looked up only after the snapshot parsed; a missing plans folder is then a state error.
  if (harness !== undefined || !absent(pdir) || !isEmptyThreads(readJson(path)))
    return deferNow("snapshot needs the plans and the evaluator");
  return failed("restore access to valid plan and conversation tick state");
}

/** `tick <snapshot>`: a snapshot (and its plan) that does not exist. */
function single(env: BoardEnv, file: string): SelectionResult {
  const path = resolve(env.cwd, pathArg(file));
  const plan = path.endsWith(SNAPSHOT_SUFFIX) ? path.slice(0, -SNAPSHOT_SUFFIX.length) : path;
  if (!absent(path) || !absent(plan + ".md")) return deferNow("snapshot or plan present");
  return failed("restore access to valid tick and thread state files");
}

type Request = {
  mine: string | undefined;
  harness: string | undefined;
  snapshot: string | undefined;
};

/** The argument refusals in the oracle's order: owner id, `--managed`, input choice, snapshot count. */
function refusal(parsed: Parsed, ask: Request): SelectionResult | undefined {
  const files = parsed.positionals;
  const { mine, harness, snapshot } = ask;
  if (mine !== undefined && !isThreadId(mine))
    return refuse("pass a valid owner conversation ID with --mine");
  const batched = harness !== undefined || snapshot !== undefined;
  const plan = files.length === 1 && files[0]?.endsWith(SNAPSHOT_SUFFIX) === true;
  if (parsed.flags.has("--managed") && (batched || !plan))
    return refuse("use tick --managed with the single plan's <slug>.threads.json snapshot");
  if (batched) {
    const clash =
      harness !== undefined ? snapshot !== undefined || files.length === 0 : files.length > 0;
    return clash
      ? refuse("choose tick --snapshot FILE or tick --from HARNESS LISTING...")
      : undefined;
  }
  if (files.length !== 1 || parsed.flags.has("--plans-dir") || mine !== undefined)
    return refuse("pass tick <snapshot> or tick --plans-dir <dir> --snapshot <file>");
  return undefined;
}

/**
 * `orch.py tick` on a host with no assets, plans or ledger: the argument refusals and the
 * unreadable-input errors. Evaluating a readable snapshot defers (the supervision evaluator is
 * not wired to plan files yet).
 */
export function runTickCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseArgs(argv, VALUED, SWITCHES, PATHS);
  requireQuietHost(env);
  const mine = parsed.flags.get("--mine");
  const from = parsed.flags.get("--from");
  if (typeof from === "string" && !HARNESSES.includes(from))
    return deferNow("harness choice needs argparse");
  const ask: Request = {
    mine: typeof mine === "string" ? mine : undefined,
    harness: typeof from === "string" ? from : undefined,
    snapshot: pathFlag(parsed, "--snapshot"),
  };
  const refused = refusal(parsed, ask);
  if (refused !== undefined) return refused;
  if (ask.harness !== undefined || ask.snapshot !== undefined)
    return batch(env, parsed, ask.harness);
  return single(env, parsed.positionals[0] ?? "");
}
