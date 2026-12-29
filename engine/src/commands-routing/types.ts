import { join, resolve } from "node:path";

import type { SelectCapture } from "../commands/ops/discover.ts";
import {
  metered,
  reviewsLockBudget,
  ReviewsLockTimeoutError,
  type LockMeter,
  type ReviewsLockBudget,
} from "../commands/review/reviews-lock.ts";
import {
  Deferral as CommandDeferral,
  deferralReason,
  finishedResult,
} from "../commands/shared/result.ts";
import { selectLockAction } from "./select-lock-action.ts";

export { deferralReason };

/** What the discovery bridge would pass to Python and print before its answer. */
export type SelectContext = {
  harness: string;
  actionHarness: string;
  actionAssets?: string | undefined;
  actionCatalog?: string | undefined;
  note: string;
};

/** What the commands an answer prints repeat of the call. */
export const repeatedFlags = (
  context: SelectContext | undefined,
): { current_harness: string; assets: string | undefined; catalog: string | undefined } => ({
  current_harness: context?.actionHarness ?? "",
  assets: context?.actionAssets,
  catalog: context?.actionCatalog,
});

/** What a review cap command repeats, which also names the ledger. */
export const capFlags = (
  { context, given }: { context?: SelectContext; given?: GivenPlace },
  ledger: string | undefined,
): ReturnType<typeof repeatedFlags> & { ledger: string | undefined } => {
  const { current_harness, assets, catalog } = repeatedFlags(context);
  if (given === undefined) return { current_harness, assets, catalog, ledger };
  return { current_harness, assets: given.assets, catalog: given.catalog, ledger: given.ledger };
};

/** A recording whose ranking inputs Python opens only once it holds the reviews lock. */
export type LockedInputs = {
  held: boolean;
  /** Ends the call under the lock, without a defer, on the inputs as they are now. */
  again: () => never;
};

type SelectHooks = {
  beforeLock?: (attempt: number) => void;
  onReload?: () => void;
  onLockMs?: (ms: number) => void;
};

/** An explicit `--now`: its instant and offset, and the text Python writes for it. */
export type RoutingClock = {
  readonly ms: number;
  readonly offsetMinutes: number;
  readonly stamp: string;
};

/** Inputs the caller resolves once; nothing here reads the process environment. */
export type RoutingEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** Checkout root of `cwd` as Python resolves it; empty when unknown, and the ranking defers. */
  repoRoot: string;
  /** The caller's environment; names the harness a provider alias belongs to. */
  env: Readonly<Record<string, string | undefined>>;
  /** Optional lifecycle hooks for concurrency tests and lock measurements. */
  selectHooks?: SelectHooks | undefined;
  selectCapture?: SelectCapture | undefined;
  /** For the call's record: tries, and `lockBudget`'s wait once the command ends. */
  lockMeter?: LockMeter | undefined;
  queryFiles?: import("./select-query-files.ts").QueryFiles | undefined;
  /** `--ledger`; else the ledger beside the assets. */
  ledgerPath?: string | undefined;
  /** `--now`; else the wall clock. */
  clock?: RoutingClock | undefined;
  /** The command's one lock-wait budget; `lockWaitMs` is readable after the call. */
  lockBudget?: ReviewsLockBudget | undefined;
};

/** What the commands an escalation prints repeat: its `--repo` directory and its paths, as typed. */
export type GivenPlace = {
  checkout: string | undefined;
  assets: string | undefined;
  catalog: string | undefined;
  ledger: string | undefined;
};

/** Where an escalation runs, and the repository name it was given. */
export type EscalationPlace = {
  env: RoutingEnv;
  repo: string;
  /** Whether each `--repo` value still names a directory, or still does not. */
  unchanged: () => boolean;
  given: GivenPlace;
  /** `--repo` names a directory in another user's home. */
  foreign?: true;
};

/** The ledger of a call whose assets are in `folder`. */
export const ledgerFile = (env: RoutingEnv, folder: string): string =>
  env.ledgerPath === undefined ? join(folder, "ledger.jsonl") : resolve(env.cwd, env.ledgerPath);

export const lockBudget = (env: RoutingEnv): ReviewsLockBudget =>
  env.lockBudget ?? reviewsLockBudget(env.env);

/** `run`, one whole command, under one lock-wait budget; its record gets the budget's wait. */
export function withLockBudget(
  host: RoutingEnv,
  run: (env: RoutingEnv) => RoutingResult,
): RoutingResult {
  const budget = lockBudget(host);
  const env: RoutingEnv = { ...host, lockBudget: budget };
  return metered(budget, host.lockMeter, () => run(env));
}

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type RoutingResult =
  | { kind: "handled"; exitCode: number; stdout: string; stderr: string }
  | { kind: "defer"; reason: string };

class Deferral extends CommandDeferral {}

class ConflictDeferral extends Deferral {}

class Finished extends Error {
  result: RoutingResult;
  constructor(result: RoutingResult) {
    super("finished");
    this.result = result;
  }
}

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

/** Conflict under lock that may trigger a bounded re-read outside the lock. */
export function conflictDefer(reason: string): never {
  throw new ConflictDeferral(reason);
}
export const isConflict = (error: unknown): boolean => error instanceof ConflictDeferral;
/** What a broad catch must rethrow: a conflict may be retried, and a spent lock budget must not
 * become a defer. A decided result must reach `guarded`. */
export const mustSurface = (error: unknown): boolean =>
  isConflict(error) ||
  error instanceof ReviewsLockTimeoutError ||
  error instanceof Finished ||
  finishedResult(error) !== undefined;

/** Ends the command with a decided result from anywhere below `guarded`. */
export function finish(result: RoutingResult): never {
  throw new Finished(result);
}

export function guarded(
  run: () => RoutingResult,
  selectArgv?: readonly string[],
  onInputRefusal?: () => void,
): RoutingResult {
  try {
    return run();
  } catch (error) {
    if (error instanceof Finished) return error.result;
    const result = finishedResult(error);
    const reason =
      deferralReason(error) ?? (result?.status === "defer" ? result.reason : undefined);
    if (reason !== undefined) return { kind: "defer", reason };
    if (result?.status === "handled") {
      onInputRefusal?.();
      return {
        kind: "handled",
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }
    // Python would queue on the same lock and hold it for seconds: fail closed instead.
    if (error instanceof ReviewsLockTimeoutError)
      return handled(1, [action(selectLockAction(error, selectArgv ?? []))]);
    throw error;
  }
}

export const isFinished = (error: unknown): boolean =>
  error instanceof Finished || finishedResult(error) !== undefined;

export const handled = (exitCode: number, lines: string[], stderr = ""): RoutingResult => ({
  kind: "handled",
  exitCode,
  stdout: lines.map((line) => line + "\n").join(""),
  stderr,
});

export const action = (text: string): string => "action: " + text;
export { transfersSet, withoutPython } from "../commands/shared/standalone.ts";
