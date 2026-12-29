import { resolve } from "node:path";

import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { activeWorkerIds, claim } from "./claim.ts";
import { codexInput, listingInput, snapshotInput } from "./input.ts";
import { absent, plansDir, plansEntries, requireQuietHost, type BoardEnv } from "./sandbox.ts";
import { clock, failed, RESTORE } from "./state.ts";
import { isThreadId, lexical, parseTickArgs, pathArg, pathFlag, type Parsed } from "./tick-args.ts";
import {
  tickClock,
  tickHost,
  TickPolicyReadError,
  tickScope,
  type TickOptions,
} from "./tick-host.ts";
import { requirePlainInput } from "./tick-recovery.ts";
import { savingCaches, singleTick } from "./tick-single.ts";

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
  host: TickOptions,
): SelectionResult {
  const pdir = plansDir(env, pathFlag(parsed, "--plans-dir"));
  const snapshot = pathFlag(parsed, "--snapshot");
  if (harness === undefined && snapshot === undefined)
    return deferNow("input adapter needs Python");
  let wantedIds: Set<string> | undefined;
  if (harness === "codex") {
    clock(parsed, env.env ?? process.env);
    const names = plansEntries(pdir);
    if (names === undefined) return failed("provide readable conversation snapshot JSON");
    wantedIds = activeWorkerIds(env, pdir, names, host);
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
        ? codexInput(files, wantedIds)
        : listingInput(files);
  if ("fault" in input) return failed(input.fault);
  const names = plansEntries(pdir);
  if (names === undefined) return failed(RESTORE);
  requirePlainInput(input);
  const when = tickClock(parsed, env.env ?? process.env, host.nudgeZone);
  return claim(env, parsed, pdir, names, input, host, when);
}

/** `tick <snapshot>`: a snapshot (and its plan) that does not exist, else `singleTick`. */
function single(env: BoardEnv, parsed: Parsed): SelectionResult {
  const path = resolve(env.cwd, pathArg(parsed.positionals[0] ?? ""));
  const plan = path.endsWith(SNAPSHOT_SUFFIX) ? path.slice(0, -SNAPSHOT_SUFFIX.length) : path;
  if (!absent(path) || !absent(plan + ".md")) return singleTick(env, parsed);
  if (parsed.flags.has("--repo")) tickHost(env, parsed);
  requireQuietHost(env);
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
 * `--full` and Codex recovery steps). The single snapshot tick answers a missing snapshot on a
 * host with no assets or ledger, and an existing quiet one on a host with both (`singleTick`).
 * `--mine` filters to the owner and adds its child plans' health (`child-health.ts`).
 */
function runParsedTick(parsed: Parsed, env: BoardEnv): SelectionResult {
  const from = parsed.flags.get("--from");
  const batched = parsed.flags.has("--from") || parsed.flags.has("--snapshot");
  const mine = parsed.flags.get("--mine");
  const ask: Request = {
    mine: typeof mine === "string" ? mine : undefined,
    harness: typeof from === "string" ? from : undefined,
    snapshot: pathFlag(parsed, "--snapshot"),
  };
  const refused = refusal(parsed, ask);
  if (refused !== undefined) {
    tickHost(env, parsed);
    return refused;
  }
  if (!batched) return single(env, parsed);
  const host = tickHost(env, parsed);
  return savingCaches(env, (pendingCache) =>
    batch(env, parsed, ask.harness, { ...host, pendingCache }),
  );
}

export function runTickCommand(argv: readonly string[], env: BoardEnv): SelectionResult {
  const parsed = parseTickArgs(argv, env.env ?? process.env);
  if (!("flags" in parsed)) return parsed;
  try {
    return runParsedTick(parsed, tickScope(env, parsed));
  } catch (error) {
    if (error instanceof TickPolicyReadError) return refuse(error.message);
    throw error;
  }
}
