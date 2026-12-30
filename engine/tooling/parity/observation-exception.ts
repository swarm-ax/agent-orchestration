// D-908-observation-only, the one rule a differential or a replay may use to count a gate difference
// as declared (`deliberate-diffs.json`, #908). It reads no command name and excuses no exit code.
import { observationOnly } from "../../src/commands/shared/observation-row.ts";

export const EXCEPTION_ID = "D-908-observation-only";

/** One run of a call, its clock and minted values already made equal across runs. */
interface Run {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly wrote: string;
}

export interface Difference {
  readonly python: Run;
  readonly engine: Run;
  /** Python over the same ledger without its observation-only rows. */
  readonly counterfactual: Run;
  /** The ledger rows the first two runs read. */
  readonly rows: readonly unknown[];
}

const STARTS = ["review", "landing"].map(
  (held) => `action: hold ${held}; inspect identity with orch.py correct-identity --repo-dir `,
);

/** Python's identity hold that no command clears, alone but for advisories, having written nothing. */
function deadHold({ exit, stdout, stderr, wrote }: Run): boolean {
  if (exit !== 3 || stderr !== "" || wrote !== "" || !stdout.endsWith(" --dry-run\n")) return false;
  const lines = stdout.slice(0, -1).split("\n");
  const [last, ...more] = lines.filter((line) => !line.startsWith("advisory: "));
  return (
    last !== undefined &&
    more.length === 0 &&
    STARTS.some((start) => last.startsWith(start)) &&
    last.includes(" --ledger ")
  );
}

export function knownException({ python, engine, counterfactual, rows }: Difference): boolean {
  return (
    deadHold(python) &&
    rows.some(observationOnly) &&
    engine.exit === counterfactual.exit &&
    engine.stdout === counterfactual.stdout &&
    engine.stderr === counterfactual.stderr &&
    engine.wrote === counterfactual.wrote
  );
}
