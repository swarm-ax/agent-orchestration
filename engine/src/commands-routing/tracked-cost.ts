// orch_ledger_reports.measured_costs uses the latest finished attempt per item and rung.
// Unlike calibration it joins by the ledger label, even for repeated runs.
import { PyFloat, type PyJson } from "../commands/landing/forge/py-json.ts";
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { entryRole, ledgerRefKey, parsePme } from "../commands/review/ledger-fields.ts";
import { HANDBACK_OUTCOMES, stampOf, type Row as Entry } from "../outcomes/entry.ts";
import { norm } from "../reviewer-selection/entry.ts";
import type { Evidence } from "./history.ts";
import { before, type Row } from "./rank.ts";
import { rungOf } from "./reviewer-rank.ts";
import { scores } from "./reviewer-view.ts";
import { deferNow } from "./types.ts";

type Attempt = { rung: string | undefined; complexity: unknown; rounds: Set<unknown> };
type Finish = { item: string; rung: string; rounds: number; rework: number };
const key = (row: Row) => JSON.stringify([row.provider, row.id, row.effort]);

function measuredRung(e: Entry, evidence: Evidence): string | undefined {
  const fields =
    e.effective === undefined || e.effective === null
      ? [e.provider, e.model, e.effort]
      : parsePme(e.effective);
  if (!fields) return;
  const [provider, model, effort] = fields;
  if (typeof provider !== "string" || typeof model !== "string" || typeof effort !== "string")
    return;
  const id = evidence.resolve(model, true, true)[0]?.get("id") ?? norm(model);
  return JSON.stringify([provider, id, effort.toLowerCase()]);
}

function recent(row: Entry, now: number, hours: number): boolean {
  const at = stampOf(row.ts);
  return at !== undefined && at <= now * 1000 && now * 1000 - at <= hours * 3600000000;
}

function finish(
  row: Entry,
  attempt: Attempt,
  evidence: Evidence,
  item: string,
): Finish | null | undefined {
  if (row.event !== "complete") return;
  const done = row.outcome === "ok" || row.outcome === "rework";
  if (!done && !HANDBACK_OUTCOMES.includes(row.outcome)) return;
  if (Object.hasOwn(row, "effective")) attempt.rung = measuredRung(row, evidence);
  if (!done) return;
  const rung = attempt.rung;
  if (rung === undefined || !recent(row, evidence.now, 720)) return null;
  return { item, rung, rounds: attempt.rounds.size, rework: Number(row.outcome === "rework") };
}

function measuredItem(row: Entry, aliases: ReturnType<typeof repoAliases>): string | undefined {
  const ref = ledgerRefKey(row.ref);
  if (ref === null || (row.repo !== undefined && row.repo !== null && typeof row.repo !== "string"))
    return;
  return JSON.stringify([aliasRepo(row.repo, aliases), ref]);
}

function attempts(evidence: Evidence) {
  const { rows, assets, complexity, now } = evidence;
  const aliases = repoAliases(assets);
  const active = new Map<string, Attempt>();
  const finished = new Map<string, Finish>();
  const away = new Map<string, string[]>();
  for (const [position, row] of rows.entries()) {
    const item = measuredItem(row, aliases);
    if (item === undefined) continue;
    const attempt = active.get(item);
    if (row.event === "review-round" && typeof row.run_id === "string")
      attempt?.rounds.add(row.run_id || position);
    if (entryRole(row) !== "implementer") continue;
    if (row.event === "select")
      active.set(item, {
        rung: measuredRung(row, evidence),
        complexity: row.complexity,
        rounds: new Set(),
      });
    if (!attempt || attempt.complexity !== complexity) continue;
    if (
      row.event === "escalate" &&
      typeof row.from === "string" &&
      row.from.includes(":") &&
      recent(row, now, 720)
    ) {
      const source = measuredRung({ effective: row.from }, evidence);
      if (source !== undefined && source === attempt.rung)
        away.set(item, [...(away.get(item) ?? []), source]);
    }
    const result = finish(row, attempt, evidence, item);
    if (result === undefined) continue;
    active.delete(item);
    if (result !== null) finished.set(JSON.stringify([item, result.rung]), result);
  }
  return { finished, away };
}

function costs(evidence: Evidence) {
  const { finished, away } = attempts(evidence);
  const items = new Set<string>();
  const stats = new Map<
    string,
    { count: number; rounds: number; rework: number; escalations: number }
  >();
  for (const result of finished.values()) {
    items.add(result.item);
    const stat = stats.get(result.rung) ?? { count: 0, rounds: 0, rework: 0, escalations: 0 };
    stat.count++;
    stat.rounds += result.rounds;
    stat.rework += result.rework;
    stats.set(result.rung, stat);
  }
  for (const item of items)
    for (const rung of away.get(item) ?? []) {
      const stat = stats.get(rung);
      if (stat) stat.escalations++;
    }
  return stats;
}

/** Reorder measured slots only, leaving unmeasured candidates in place. */
export function measuredOrder(
  rows: readonly Row[],
  evidence: Evidence,
): { order: Row[]; measured: Map<Row, number[]> } {
  const stats = costs(evidence);
  const measured = new Map<Row, number[]>();
  const groups = new Map<string, number[]>();
  const order = [...rows];
  for (const [i, row] of rows.entries()) {
    const stat = stats.get(key(row));
    if (!stat || stat.count < 5) continue;
    measured.set(row, [
      stat.rounds / stat.count,
      stat.rework / stat.count,
      stat.escalations / stat.count,
    ]);
    const group = JSON.stringify(row.key.slice(0, 7));
    groups.set(group, [...(groups.get(group) ?? []), i]);
  }
  for (const positions of groups.values()) {
    const members = positions
      .map((i) => rows[i] as Row)
      .sort((a, b) => before(measured.get(a) ?? [], measured.get(b) ?? []) || before(a.key, b.key));
    positions.forEach((i, j) => {
      order[i] = members[j] as Row;
    });
  }
  return { order, measured };
}

export function checkHandbacks(evidence: Evidence): void {
  const { rows, now } = evidence;
  if (
    rows.some(
      (row) =>
        row.event === "complete" &&
        entryRole(row) === "implementer" &&
        HANDBACK_OUTCOMES.includes(row.outcome) &&
        recent(row, now, 24),
    )
  )
    deferNow("early handbacks may demote a rung");
}

export function breakdown(
  rows: readonly Row[],
  measured: Map<Row, number[]>,
  plansDir: string,
): ReturnType<typeof scores> {
  const rated = rows.map((row) => [rungOf(row), row.key[11] as number] as const);
  const result = scores(rated, plansDir);
  const tail = [...rows].sort((a, b) => before(a.key.slice(6), b.key.slice(6)));
  for (const row of rows) {
    const rung = rungOf(row);
    const detail = new Map(result.get(rung));
    const cost = measured.get(row);
    if (cost) {
      const values: PyJson[] = [];
      for (const n of cost) values.push(new PyFloat(n));
      detail.set("measured_cost", values);
    }
    const hard: PyJson[] = [0];
    for (const [i, n] of row.key.slice(0, 5).entries())
      hard.push(i === 2 && row.pace?.floatPenalty === true ? new PyFloat(n) : n);
    detail.set(
      "calibration_replay",
      new Map<string, PyJson>([
        ["hard", hard],
        ["tail", tail.indexOf(row)],
        ["pacing", new PyFloat(row.surplus)],
        ["emergency", row.emergency],
      ]),
    );
    result.set(rung, detail);
  }
  return result;
}
