// What the ledger decides before `escalate` looks for a rung: the findings threshold, an early handback, and the escalations the item has already spent.
import { entryRole, ledgerRefKey, parsePme } from "../commands/review/ledger-fields.ts";
import { findingTotal } from "../commands/review/report-inputs.ts";
import { preference, preferenceNumber } from "../core/assets.ts";
import { HANDBACK_OUTCOMES, stampOf } from "../outcomes/entry.ts";
import * as models from "../reviewer-selection/entry.ts";
import { belongs } from "./escalate-item.ts";
import type { Current, Escalation } from "./escalate-step.ts";
import type { HeldItem } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { action, handled, type RoutingResult } from "./types.ts";

type Row = SelectHost["rows"][number];

/** The runs whose last handback in the window names this rung, by `key`. */
function handbacks(
  rows: readonly Row[],
  host: SelectHost,
  rung: string,
  hours: number,
  key: (row: Row, index: number) => unknown,
): number {
  const latest = new Map<unknown, Row>();
  for (const [index, row] of rows.entries()) {
    const age = host.now.ms * 1000 - (stampOf(row.ts) ?? Infinity);
    if (age >= 0 && age <= hours * 3600000000 && HANDBACK_OUTCOMES.includes(row.outcome))
      latest.set(key(row, index), row);
  }
  const design = preference(host.assets, "select.count_design_blocks") === true;
  return [...latest.values()].filter((row) => {
    if (!design && row.outcome !== "incomplete") return false;
    const parsed = parsePme(row.effective);
    return parsed !== undefined && rungOf(host, parsed[0], parsed[1], parsed[2]) === rung;
  }).length;
}

function rungOf(host: SelectHost, provider: string, model: string, effort: string): string {
  const id = host.resolve(model, true, true)[0]?.get("id");
  return `${provider}:${typeof id === "string" ? id : models.norm(model)}@${effort}`;
}

/** `_status_handback_action`: the advisory it prints, and its action when it answers the call. */
function statusHandback(
  host: SelectHost,
  at: HeldItem,
  { pair, label, rung: current }: Current,
  pairs: readonly string[],
): { lines: string[]; act?: string } {
  const limit = preferenceNumber(host.assets, "select.early_handback_limit", 2);
  const hours = preferenceNumber(host.assets, "select.early_handback_window_hours", 24);
  if (limit === 0) return { lines: [] };
  const rung = rungOf(host, current.provider, current.model, current.effort);
  const rows = host.rows.filter((r) => r.event === "complete" && entryRole(r) === "implementer");
  // The advisory skips a run or repository that is not text; the item's count keys such a run by row.
  const isText = (value: unknown): boolean => typeof (value ?? "") === "string";
  const named = rows.filter((row) => isText(row.repo) && isText(row.run_id));
  const every = handbacks(named, host, rung, hours, (row) =>
    JSON.stringify([row.repo ?? null, ledgerRefKey(row.ref), row.run_id ?? null]),
  );
  const own = rows.filter((row) => HANDBACK_OUTCOMES.includes(row.outcome) && belongs(row, at));
  const count = handbacks(own, host, rung, hours, ({ repo, run_id: run }, index) =>
    JSON.stringify([repo ?? null, typeof run === "string" && run !== "" ? run : index]),
  );
  const lines: string[] = [];
  if (every >= limit)
    lines.push(`advisory: select would demote ${rung} (${every} early handbacks in ${hours}h)`);
  if (count === 0 || (count >= limit && pairs.every((other) => other === pair))) return { lines };
  const act =
    count >= limit
      ? `remove ${pair} from --available and rerun select --role implementer for the next candidate`
      : `continue (${count} of ${limit}) on ${label}; if it hands back early again, log the continued turn with a new --run-id and rerun escalate`;
  return { lines, act };
}

/** The answer the item's history gives, or the escalations it has spent and the lines so far. */
export function escalationHistory(
  host: SelectHost,
  call: Escalation,
  at: HeldItem,
  threshold: number,
  here: Current,
  pairs: readonly string[],
): { answer: RoutingResult } | { done: number; lines: string[] } {
  const { role, cause, findings = 0 } = call;
  if (cause === "findings" && findings < threshold) {
    const why = `findings below threshold: ${findings} < ${threshold}`;
    return { answer: handled(0, [action(`no escalation (${why}); continue on ${here.label}`)]) };
  }
  const early =
    role === "implementer" && cause === "status" && call.approved !== true
      ? statusHandback(host, at, here, pairs)
      : { lines: [] };
  if (early.act !== undefined) return { answer: handled(0, [...early.lines, action(early.act)]) };
  const done = host.rows.filter(
    (row) => row.event === "escalate" && entryRole(row) === role && belongs(row, at),
  ).length;
  return { done, lines: early.lines };
}

/** Blocking review findings since the last implementer escalation, in ledger order. */
export function escalationFindings(
  host: SelectHost,
  at: HeldItem,
  implementer: unknown,
  call: Escalation,
): number | undefined {
  if (call.cause !== "findings" || call.findings !== undefined) return call.findings;
  const { repo, item } = at;
  return findingTotal(
    { repo, ref: item.ref, implementer, aliases: item.aliases ?? new Map() },
    undefined,
    {
      entries: () => host.rows.entries(),
      shadowMatch: (row, admitted) => admitted && belongs(row, at, true),
      redesignRounds: () => [],
    },
  );
}
