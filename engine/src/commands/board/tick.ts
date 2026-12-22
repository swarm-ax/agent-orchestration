import { resolve } from "node:path";

import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { isThreadId, parseArgs, pathArg, pathFlag, type Parsed } from "./args.ts";
import { readPages, UNREADABLE } from "./listing.ts";
import { readJson } from "./read.ts";
import { absent, plansDir, requireQuietHost, type BoardEnv } from "./sandbox.ts";

const VALUED = ["--mine", "--from", "--snapshot", "--plans-dir"];
const SWITCHES = ["--managed"];
const PATHS = ["--snapshot", "--plans-dir"];
const HARNESSES = ["t3", "codex"];
const SNAPSHOT_SUFFIX = ".threads.json";

const UNREADABLE_INPUT = "provide readable conversation snapshot JSON";
const refuse = (text: string): SelectionResult => handled(1, [action(text)]);
const failed = (decision: string): SelectionResult =>
  handled(1, ["error: 1 problem(s); action: " + decision]);

/** A conversation snapshot file must be an object whose `threads` is an array. */
function snapshotFault(file: string): string | undefined {
  if (absent(file)) return UNREADABLE;
  const data = readJson(file);
  const listed =
    typeof data === "object" &&
    data !== null &&
    !Array.isArray(data) &&
    Object.hasOwn(data, "threads") &&
    Array.isArray((data as Record<string, unknown>).threads);
  return listed ? undefined : "repair invalid conversation snapshot; provide a threads array";
}

/**
 * `tick --snapshot FILE` / `tick --from t3 LISTING...`: the input is read and checked as the
 * oracle does, then a missing plans folder is a state error. A plans folder that exists defers:
 * the oracle then takes file locks and writes the tick state, which cannot be matched safely.
 */
function batch(env: BoardEnv, parsed: Parsed, harness: string | undefined): SelectionResult {
  const pdir = plansDir(env, pathFlag(parsed, "--plans-dir"));
  const snapshot = pathFlag(parsed, "--snapshot");
  if (harness === "codex" || (harness === undefined && snapshot === undefined))
    return deferNow("input adapter needs Python");
  const files = (harness === undefined ? [snapshot ?? ""] : parsed.positionals).map((file) =>
    resolve(env.cwd, pathArg(file)),
  );
  const pages = harness === undefined ? undefined : readPages(files);
  const fault =
    pages === undefined
      ? snapshotFault(files[0] ?? "")
      : "fault" in pages
        ? pages.fault
        : undefined;
  if (fault !== undefined) return failed(fault === UNREADABLE ? UNREADABLE_INPUT : fault);
  if (!absent(pdir)) return deferNow("plans folder present: locks and tick state need Python");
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
