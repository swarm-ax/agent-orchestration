/** Inputs the caller resolves once; nothing here reads the process environment. */
export type RetroEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** Process environment; variables that steer git, caches or the engine make every command defer. */
  env?: Readonly<Record<string, string | undefined>>;
};

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type RetroCommandResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

class Deferral extends Error {}

class Finished extends Error {
  result: RetroCommandResult;
  constructor(result: RetroCommandResult) {
    super("finished");
    this.result = result;
  }
}

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

export function guarded(run: () => RetroCommandResult): RetroCommandResult {
  try {
    return run();
  } catch (error) {
    if (error instanceof Deferral) return { status: "defer", reason: error.message };
    if (error instanceof Finished) return error.result;
    return { status: "defer", reason: "handler failed" };
  }
}

export const handled = (exitCode: number, lines: string[], stderr = ""): RetroCommandResult => ({
  status: "handled",
  exitCode,
  stdout: lines.map((line) => line + "\n").join(""),
  stderr,
});

/** Ends the command with a decided result from anywhere below `guarded`. */
export function finish(result: RetroCommandResult): never {
  throw new Finished(result);
}

/** A refusal: the oracle prints one `action:` line and exits 1. */
export const refuse = (action: string): never => finish(handled(1, ["action: " + action]));
