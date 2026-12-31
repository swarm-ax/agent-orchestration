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

const RETRO_DUE =
  /^advisory: retro due for (.+?) \(([1-9]\d*) new friction row\(s\)((?:, [1-9]\d* P[0-3])*)\); run ([^\n]*\bretro-check(?:\s[^\n]*)?)$/u;

interface Reminder {
  readonly at: number;
  readonly repo: string;
  readonly count: number;
  readonly severities: readonly number[];
  readonly run: string;
}

/** The text's reminder lines, and the text without them, byte for byte. */
function split(stdout: string): { due: Reminder[]; rest: string } {
  const due: Reminder[] = [];
  const kept = stdout.split("\n").filter((line, at) => {
    const found = RETRO_DUE.exec(line);
    if (found === null) return true;
    const [, repo = "", count = "", tail = "", run = ""] = found;
    const severities = [0, 0, 0, 0];
    for (const [, many = "", level = ""] of tail.matchAll(/, (\d+) P([0-3])/gu))
      severities[Number(level)] = (severities[Number(level)] ?? 0) + Number(many);
    due.push({ at, repo, count: Number(count), severities, run });
    return false;
  });
  return { due, rest: kept.join("\n") };
}

const total = (numbers: readonly number[]): number => numbers.reduce((sum, each) => sum + each, 0);

function friction(row: unknown): boolean {
  if (row instanceof Map) return row.get("event") === "friction";
  return typeof row === "object" && row !== null && "event" in row && row.event === "friction";
}

/** `after` is `before` with at most `added` more friction rows counted. */
function grew(before: Reminder, after: Reminder, added: number): boolean {
  const more = after.count - before.count;
  const rises = after.severities.map((many, level) => many - (before.severities[level] ?? 0));
  return (
    after.at === before.at &&
    after.repo === before.repo &&
    after.run === before.run &&
    more > 0 &&
    more <= added &&
    rises.every((rise) => rise >= 0) &&
    total(rises) <= more
  );
}

/** Whether two landing answers differ only in the retro reminder, by what the omitted friction rows
 * add to it: it counts the ledger's real rows, so a reminder may also appear. */
function reminded(engine: string, counterfactual: string, rows: readonly unknown[]): boolean {
  const omitted = rows.filter((row) => observationOnly(row) && friction(row)).length;
  const ours = split(engine);
  const theirs = split(counterfactual);
  const [after, ...extra] = ours.due;
  const [before, ...others] = theirs.due;
  if (omitted === 0 || after === undefined || extra.length > 0 || others.length > 0) return false;
  const lines = engine.split("\n");
  if (after.at === lines.findLastIndex((line) => line !== "")) return false;
  if (ours.rest !== theirs.rest) return false;
  if (before !== undefined) return grew(before, after, omitted);
  return after.count <= rows.filter(friction).length && total(after.severities) <= after.count;
}

export function knownException({ python, engine, counterfactual, rows }: Difference): boolean {
  const held = deadHold(python);
  return (
    held !== null &&
    rows.some(observationOnly) &&
    engine.exit === counterfactual.exit &&
    engine.stderr === counterfactual.stderr &&
    engine.wrote === counterfactual.wrote &&
    (engine.stdout === counterfactual.stdout ||
      (held === "landing" && reminded(engine.stdout, counterfactual.stdout, rows)))
  );
}
