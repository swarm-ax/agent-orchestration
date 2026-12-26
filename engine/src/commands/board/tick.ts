import { resolve } from "node:path";

import { persistReducedWrites, type PendingReducedWrite } from "../../host/ledger-cache.ts";
import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { isThreadId, lexical, parseArgs, pathArg, pathFlag, type Parsed } from "./args.ts";
import { claim } from "./claim.ts";
import { codexInput, listingInput, snapshotInput } from "./input.ts";
import {
  absent,
  planFile,
  plansDir,
  plansEntries,
  requireQuietHost,
  type BoardEnv,
} from "./sandbox.ts";
import { clock, failed, RESTORE, type TickHost } from "./state.ts";
import { tickHost } from "./tick-host.ts";
import { requirePlainInput } from "./tick-recovery.ts";

const VALUED = ["--mine", "--from", "--snapshot", "--plans-dir", "--now"];
const SWITCHES = ["--managed", "--full"];
const PATHS = ["--snapshot", "--plans-dir"];
const HARNESSES = ["t3", "codex"];
const SNAPSHOT_SUFFIX = ".threads.json";

const refuse = (text: string): SelectionResult => handled(1, [action(text)]);

/**
 * `tick --snapshot FILE` / `tick --from t3 LISTING...`: the input is read and checked as the
 * oracle does, then a missing plans folder is a state error and a folder is ticked (`claim`).
 */
function batch(
  env: BoardEnv,
  parsed: Parsed,
  harness: string | undefined,
  host: TickHost,
): SelectionResult {
  const pdir = plansDir(env, pathFlag(parsed, "--plans-dir"));
  const snapshot = pathFlag(parsed, "--snapshot");
  if (harness === undefined && snapshot === undefined)
    return deferNow("input adapter needs Python");
  if (harness === "codex") {
    clock(parsed, env.env ?? process.env);
    const names = plansEntries(pdir);
    if (names === undefined) return failed("provide readable conversation snapshot JSON");
    if (names.some(planFile)) deferNow("Codex active plan selection needs Python");
  }
  if (harness === "codex" && parsed.positionals.some((path) => lexical.test(path)))
    deferNow("Codex input path form needs Python");
  const files = (harness === undefined ? [snapshot ?? ""] : parsed.positionals).map((file) =>
    resolve(env.cwd, pathArg(file)),
  );
  const input =
    harness === undefined
      ? snapshotInput(files[0] ?? "")
      : harness === "codex"
        ? codexInput(files)
        : listingInput(files);
  if ("fault" in input) return failed(input.fault);
  const names = plansEntries(pdir);
  if (names === undefined) return failed(RESTORE);
  requirePlainInput(input);
  return claim(env, parsed, pdir, names, input, host);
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
 * `orch.py tick`: the argument refusals on any host `tickHost` reads, the unreadable-input errors,
 * and the batch tick of an existing plans folder with its recovery blocks (`claim`, including
 * `--full` and Codex recovery steps). The single snapshot tick needs a host with no assets or
 * ledger. `--mine` filters to the owner and adds its child plans' health (`child-health.ts`).
 */
export function runTickCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseArgs(argv, VALUED, SWITCHES, PATHS);
  const from = parsed.flags.get("--from");
  if (
    from === "codex" &&
    parsed.flags.has("--mine") &&
    !parsed.flags.has("--snapshot") &&
    parsed.positionals.length > 0
  )
    return deferNow("input adapter needs Python");
  const batched = parsed.flags.has("--from") || parsed.flags.has("--snapshot");
  const mine = parsed.flags.get("--mine");
  if (typeof from === "string" && !HARNESSES.includes(from))
    return deferNow("harness choice needs argparse");
  const ask: Request = {
    mine: typeof mine === "string" ? mine : undefined,
    harness: typeof from === "string" ? from : undefined,
    snapshot: pathFlag(parsed, "--snapshot"),
  };
  const refused = refusal(parsed, ask);
  const host = batched || refused !== undefined ? tickHost(env, parsed) : undefined;
  if (refused !== undefined) return refused;
  if (host === undefined) {
    requireQuietHost(env);
    return single(env, parsed.positionals[0] ?? "");
  }
  const pendingCache: PendingReducedWrite[] = [];
  const result = batch(env, parsed, ask.harness, { ...host, pendingCache });
  if (result.kind === "handled" && result.exitCode === 0)
    persistReducedWrites(pendingCache, env.env ?? process.env);
  return result;
}
