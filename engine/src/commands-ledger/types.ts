/** Inputs the caller resolves once; nothing here reads the process environment. */
export type LedgerEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
};

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type LedgerCommandResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

class Deferral extends Error {}

class Finished extends Error {
  result: LedgerCommandResult;
  constructor(result: LedgerCommandResult) {
    super("finished");
    this.result = result;
  }
}

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

/** Ends the command with a decided result from anywhere below `guarded`. */
export function finish(result: LedgerCommandResult): never {
  throw new Finished(result);
}

export function guarded(run: () => LedgerCommandResult): LedgerCommandResult {
  try {
    return run();
  } catch (error) {
    if (error instanceof Deferral) return { status: "defer", reason: error.message };
    if (error instanceof Finished) return error.result;
    return { status: "defer", reason: "handler failed" };
  }
}

export const handled = (exitCode: number, lines: string[], stderr = ""): LedgerCommandResult => ({
  status: "handled",
  exitCode,
  stdout: lines.map((line) => line + "\n").join(""),
  stderr,
});

/** A refusal: the oracle prints the problem (optional) and an `action:` line, then exits 1. */
export const refuse = (action: string, ...errors: string[]): never =>
  finish(handled(1, [...errors, "action: " + action]));
