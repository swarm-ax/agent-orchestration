import { noteHandlerError } from "./handler-error.ts";

/** `defer` means: run the Python oracle (fail closed, never a guess). */
export type CommandResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

export class Deferral extends Error {}

class Finished extends Error {
  result: CommandResult;
  constructor(result: CommandResult) {
    super("finished");
    this.result = result;
  }
}

/** A user-correctable selection failure. Preserve it across adapters with different result types. */
export class SelectionRefusal extends Finished {
  constructor(problem: string, action: string) {
    const message = `reviewer selection: ${problem.replaceAll("\n", " ")}\naction: ${action.replaceAll("\n", " ")}`;
    super(handled(1, [], `error: ${message}\n`));
    this.name = "SelectionRefusal";
    this.message = message;
  }
}

/** The reason of a deferral thrown here, for a caller that settles another module's results. */
export const deferralReason = (error: unknown): string | undefined =>
  error instanceof Deferral ? error.message : undefined;

export function deferNow(reason: string): never {
  throw new Deferral(reason);
}

/** Ends the command with a decided result from anywhere below `guarded`. */
export function finish(result: CommandResult): never {
  throw new Finished(result);
}

export function guarded(run: () => CommandResult, failureReason?: string): CommandResult {
  try {
    return run();
  } catch (error) {
    if (error instanceof Deferral) return { status: "defer", reason: error.message };
    if (error instanceof Finished) return error.result;
    const cause = error instanceof Error ? error.message : String(error);
    if (failureReason === undefined) noteHandlerError(error);
    // The shadow record buckets on the colon.
    return { status: "defer", reason: failureReason ?? `handler failed: ${cause}` };
  }
}

export const handled = (exitCode: number, lines: string[], stderr = ""): CommandResult => ({
  status: "handled",
  exitCode,
  stdout: lines.map((line) => line + "\n").join(""),
  stderr,
});
