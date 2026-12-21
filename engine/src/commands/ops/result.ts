import { guarded, handled, type SelectionResult } from "../selection/types.ts";

export type OpsCommandResult =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };

export type OpsContext = {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  now?: () => number;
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
    raw =
      error instanceof Stop
        ? error.result
        : { kind: "defer", reason: `handler failed: ${String(error)}` };
  }
  return raw.kind === "defer"
    ? { status: "defer", reason: raw.reason }
    : { status: "handled", exitCode: raw.exitCode, stdout: raw.stdout, stderr: raw.stderr };
}

export const words = (text: string): string[] => text.split(" ");
