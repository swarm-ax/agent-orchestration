import type { SelectCapture } from "../commands/ops/discover.ts";
import type { LockMeter } from "../commands/review/reviews-lock.ts";
import { Deferral as CommandDeferral } from "../commands/shared/result.ts";

/** What the discovery bridge would pass to Python and print before its answer. */
export type SelectContext = { harness: string; actionHarness: string; note: string };

type SelectHooks = {
  beforeLock?: (attempt: number) => void;
  onReload?: () => void;
  onLockMs?: (ms: number) => void;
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
  selectHooks?: SelectHooks;
  selectCapture?: SelectCapture | undefined;
  lockMeter?: LockMeter | undefined;
};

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

/** Conflict under lock that may trigger one bounded re-read outside the lock. */
export function conflictDefer(reason: string): never {
  throw new ConflictDeferral(reason);
}
export const isConflict = (error: unknown): boolean => error instanceof ConflictDeferral;

/** Ends the command with a decided result from anywhere below `guarded`. */
export function finish(result: RoutingResult): never {
  throw new Finished(result);
}

export function guarded(run: () => RoutingResult): RoutingResult {
  try {
    return run();
  } catch (error) {
    if (error instanceof CommandDeferral) return { kind: "defer", reason: error.message };
    if (error instanceof Finished) return error.result;
    throw error;
  }
}

export const handled = (exitCode: number, lines: string[], stderr = ""): RoutingResult => ({
  kind: "handled",
  exitCode,
  stdout: lines.map((line) => line + "\n").join(""),
  stderr,
});

export const action = (text: string): string => "action: " + text;
