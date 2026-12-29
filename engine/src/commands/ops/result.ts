import { guarded, handled, type SelectionResult } from "../selection/types.ts";
import { noteHandlerError } from "../shared/handler-error.ts";
import type { CommandResult } from "../shared/result.ts";

export type OpsCommandResult = CommandResult;

export type OpsContext = {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  /** Test seam for the acquire token (default: 24 random bytes). */
  token?: () => string;
  /** Test seam for random bytes used when minting a token (default: `crypto.randomBytes`). */
  randomBytes?: (size: number) => Buffer;
};

class Stop extends Error {
  readonly result: SelectionResult;
  constructor(result: SelectionResult) {
    super("stop");
    this.result = result;
  }
}

export function finish(code: number, rows: string[], err = ""): never {
  throw new Stop(handled(code, rows, err));
}

export function opsResult(run: () => SelectionResult): OpsCommandResult {
  let raw: SelectionResult;
  try {
    raw = guarded(run);
  } catch (error) {
    if (error instanceof Stop) {
      raw = error.result;
    } else {
      noteHandlerError(error);
      raw = { kind: "defer", reason: `handler failed: ${String(error)}` };
    }
  }
  return raw.kind === "defer"
    ? { status: "defer", reason: raw.reason }
    : { status: "handled", exitCode: raw.exitCode, stdout: raw.stdout, stderr: raw.stderr };
}

export const words = (text: string): string[] => text.split(" ");
