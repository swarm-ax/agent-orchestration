type SelectHooks = {
  /** Invoked after each outside-lock read, before acquiring `reviews.lock.sqlite`. */
  readonly beforeLock?: (attempt: number) => void;
  /** Invoked when a conflict triggers the one bounded re-read outside `reviews.lock.sqlite`. */
  readonly onReload?: () => void;
  /** Invoked with the milliseconds spent holding `reviews.lock.sqlite`. */
  readonly onLockMs?: (ms: number) => void;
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
  /** Optional lifecycle hooks for deterministic concurrency tests and lock measurements. */
  readonly selectHooks?: SelectHooks;
};

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type RoutingResult =
  | { kind: "handled"; exitCode: number; stdout: string; stderr: string }
  | { kind: "defer"; reason: string };

class Deferral extends Error {}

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

/** A conflict under lock that the caller may resolve with one bounded re-read outside the lock. */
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
    if (error instanceof Deferral) return { kind: "defer", reason: error.message };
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
