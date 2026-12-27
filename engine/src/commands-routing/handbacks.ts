// orch_ranking._handback_runs counts runs across items, in ledger order. A later
// design block replaces an incomplete even when design blocks do not count.
import { entryRole, ledgerRefKey, parsePme } from "../commands/review/ledger-fields.ts";
import { preference, preferenceNumber } from "../core/assets.ts";
import { HANDBACK_OUTCOMES, stampOf, type Row as Entry } from "../outcomes/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { norm } from "../reviewer-selection/entry.ts";
import type { Evidence } from "./history.ts";
import type { Row } from "./rank.ts";
import { deferNow } from "./types.ts";

// Limit the clock to the common subset of parseInstant and datetime.fromisoformat.
const timestamp = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ](?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])?\Z`,
);

const nullableText = (value: unknown) =>
  value === undefined || value === null || typeof value === "string";

function latest(evidence: Evidence, hours: number) {
  const runs = new Map<string, Entry>();
  const now = evidence.now * 1000;
  for (const row of evidence.rows) {
    if (
      row.event !== "complete" ||
      entryRole(row) !== "implementer" ||
      !HANDBACK_OUTCOMES.includes(row.outcome) ||
      !nullableText(row.repo) ||
      !nullableText(row.run_id)
    )
      continue;
    if (row.ts === undefined || row.ts === null) continue;
    if (typeof row.ts !== "string" || !timestamp.test(row.ts))
      deferNow("handback timestamp needs Python");
    const at = stampOf(row.ts) ?? deferNow("handback timestamp needs Python");
    if (at > now || now - at > hours * 3600000000) continue;
    // Repository aliases do not merge runs for this counter.
    runs.set(JSON.stringify([row.repo ?? null, ledgerRefKey(row.ref), row.run_id ?? null]), row);
  }
  return runs;
}

const key = (provider: string, model: string, effort: string) =>
  JSON.stringify([provider, model, effort]);

function counts(evidence: Evidence, hours: number) {
  const design = preference(evidence.assets, "select.count_design_blocks") === true;
  const result = new Map<string, number>();
  for (const row of latest(evidence, hours).values()) {
    if (!design && row.outcome !== "incomplete") continue;
    const parsed = parsePme(row.effective);
    if (!parsed) continue;
    const [provider, model, effort] = parsed;
    const id = evidence.resolve(model, true, true)[0]?.get("id");
    const rung = key(provider, typeof id === "string" ? id : norm(model), effort);
    result.set(rung, (result.get(rung) ?? 0) + 1);
  }
  return result;
}

function compare(a: Row, b: Row): number {
  for (const field of ["provider", "id", "effort"] as const) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  return 0;
}

export function markHandbacks(rows: Row[], evidence: Evidence): string[] {
  const limit = preferenceNumber(evidence.assets, "select.early_handback_limit", 2);
  const hours = preferenceNumber(evidence.assets, "select.early_handback_window_hours", 24);
  if (limit === 0) return [];
  const byRung = counts(evidence, hours);
  const demoted = new Map<string, Row>();
  for (const [index, row] of rows.entries()) {
    const rung = key(row.provider, row.id, row.effort);
    if ((byRung.get(rung) ?? 0) < limit) continue;
    rows[index] = { ...row, demoted: true };
    demoted.set(rung, row);
  }
  const lines = [...demoted.values()]
    .sort(compare)
    .slice(0, 10)
    .map((row) => {
      const count = byRung.get(key(row.provider, row.id, row.effort));
      return `note: demoted ${row.provider}:${row.id}@${row.effort} (${count} early handbacks in ${hours}h)`;
    });
  if (demoted.size > 10) lines.push(`… ${demoted.size - 10} more (rerun with --full)`);
  return lines;
}
