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
  /** Python over `oracleLedger(rows)`; without it a `land-check` that omitted a row the reminder
   * may read is not the exception. */
  readonly oracle?: Run | undefined;
  /** The ledger rows the first two runs read. */
  readonly rows: readonly unknown[];
}

/** Python's identity hold that no command clears, alone but for advisories, having written nothing:
 * which of its two forms, or null. */
function deadHold({ exit, stdout, stderr, wrote }: Run): "review" | "landing" | null {
  if (exit !== 3 || stderr !== "" || wrote !== "" || !stdout.endsWith(" --dry-run\n")) return null;
  const lines = stdout.slice(0, -1).split("\n");
  const [last, ...more] = lines.filter((line) => !line.startsWith("advisory: "));
  if (last === undefined || more.length > 0 || !last.includes(" --ledger ")) return null;
  const form = (held: string): boolean =>
    last.startsWith(
      `action: hold ${held}; inspect identity with orch.py correct-identity --repo-dir `,
    );
  if (form("landing")) return "landing";
  return form("review") ? "review" : null;
}

/** A retro reminder, as `land-check` says it. */
const RETRO_DUE =
  /^advisory: retro due for .+? \([1-9]\d* new friction row\(s\)(?:, [1-9]\d* P[0-3])*\); run [^\n]*\bretro-check(?:\s[^\n]*)?$/u;

/** The text's reminder lines, where they stand, and the text without them, byte for byte. */
function split(stdout: string): { due: number[]; rest: string } {
  const lines = stdout.split("\n");
  const due = lines.flatMap((line, at) => (RETRO_DUE.test(line) ? [at] : []));
  return { due, rest: lines.filter((_, at) => !due.includes(at)).join("\n") };
}

type Fields = Readonly<Record<string, unknown>>;

function record(value: unknown): Fields | undefined {
  if (typeof value !== "object" || value === null || value instanceof Map) return undefined;
  return value as Fields;
}

/** A row's field, whether the row was read as an object or as `pyJsonLoads`' map. */
function field(row: unknown, key: string): unknown {
  return row instanceof Map ? row.get(key) : record(row)?.[key];
}

/** Whether a value is exactly what parsed JSON holds, so that writing it for Python loses nothing. */
function plain(value: unknown): boolean {
  if (value === null || ["boolean", "number", "string"].includes(typeof value)) return true;
  if (typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value).every(plain);
}

/** An omitted row the retro reminder may read, or one in a form the oracle cannot vouch for: the
 * others are read by no count, so leaving them inert reproduces them. */
function counts(row: unknown): boolean {
  if (!observationOnly(row)) return false;
  const event = field(row, "event");
  return !plain(row) || event === "friction" || event === "filing";
}

/** The one verified identity another row of the ledger gives the omitted row's item. */
function donor(omitted: Fields, rows: readonly unknown[]): Fields | undefined {
  const mine = record(omitted.ref_identity);
  const found = new Map<string, Fields>();
  for (const row of rows.map(record)) {
    const identity = record(row?.ref_identity);
    if (row === undefined || identity === undefined || mine === undefined) continue;
    const verified = identity.kind === "pr" || identity.kind === "issue";
    const kind = mine.item_kind === "unknown" || mine.item_kind === identity.kind;
    if (!verified || !kind || identity.version !== 1 || identity.item_id !== mine.item_id) continue;
    if (row.repo !== omitted.repo || typeof row.ref !== "string") continue;
    const { proof: _proof, ...named } = identity;
    found.set(JSON.stringify(named), row);
  }
  const [only, ...others] = found.values();
  return others.length === 0 ? only : undefined;
}

/** The ledger the oracle reads: each omitted friction row under its item's verified identity, so
 * that Python counts it, and every other omitted row inert in its place, so that no row number
 * moves. Undefined unless that is exact: a row that is not plain JSON, an omitted filing, whose
 * reservations and releases decide what counts, or a friction row with no identity to take. */
export function oracleLedger(rows: readonly unknown[]): readonly unknown[] | undefined {
  if (!rows.every(plain)) return undefined;
  const countable = rows.map((row) => {
    if (!observationOnly(row)) return row;
    const event = field(row, "event");
    if (event === "filing") return undefined;
    if (event !== "friction") return { event: "quota-sample" };
    const omitted = record(row);
    const from = omitted && donor(omitted, rows);
    return from && { ...omitted, ref: from.ref, ref_identity: from.ref_identity };
  });
  return countable.includes(undefined) ? undefined : countable;
}

/** Whether `land-check` answered as the oracle does, apart from the counterfactual only in the
 * retro reminder, which counts the ledger's real friction rows. */
function reminded({ engine, counterfactual, oracle, rows }: Difference): boolean {
  if (oracle === undefined || oracleLedger(rows) === undefined) return false;
  if (engine.exit !== oracle.exit || engine.stderr !== oracle.stderr) return false;
  if (engine.stdout !== oracle.stdout) return false;
  const ours = split(engine.stdout);
  const theirs = split(counterfactual.stdout);
  if (ours.rest !== theirs.rest || ours.due.length > 1 || theirs.due.length > 1) return false;
  if (engine.stdout === counterfactual.stdout) return true;
  const [at] = ours.due;
  const [before] = theirs.due;
  const last = engine.stdout.split("\n").findLastIndex((line) => line !== "");
  return at !== undefined && at !== last && (before === undefined || before === at);
}

export function knownException(difference: Difference): boolean {
  const { python, engine, counterfactual, rows } = difference;
  const held = deadHold(python);
  return (
    held !== null &&
    rows.some(observationOnly) &&
    engine.exit === counterfactual.exit &&
    engine.stderr === counterfactual.stderr &&
    engine.wrote === counterfactual.wrote &&
    (held === "landing" && rows.some(counts)
      ? reminded(difference)
      : engine.stdout === counterfactual.stdout)
  );
}
