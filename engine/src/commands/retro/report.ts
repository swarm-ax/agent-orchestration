/**
 * `orch.py retro-check --repo R [--repo-dir DIR] [--full] [--now T]` on a real host: the read-only
 * report (`show` in orch_retro_report.py) beside assets, plans and a ledger with archives. A running
 * retro is answered for any repository. Past that, a repository with friction or with dispatch or
 * filing rows also gets the backlog's advice, whose ranking this command does not reach yet, so it defers.
 */
import {
  deferNow,
  guarded,
  handled,
  type RetroCommandResult,
  type RetroEnv,
} from "../../commands-retro/types.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { pyTruthy } from "../landing/forge/py-value.ts";
import { rowStampUs } from "../ledger/audit-receipts.ts";
import { auditRows } from "../ledger/audit.ts";
import { gateStats, reportGateFriction } from "../ledger/gate-stats.ts";
import { readRequest, type Request } from "./report-request.ts";
import { eventsOf, PROGRESS, readRows, retroRows, unsigned, type Kept } from "./report-rows.ts";
import { signatureAdvisories } from "./signature-clusters.ts";
import { DIGIT, liveStart, routesOf, stateFrom, timeOf, type State } from "./start-state.ts";

const DAY = 24 * 3_600_000;

/** The exempt dispatches `_report_retro_progress` counts in the last day. */
function exemptCount(events: readonly PyObject[], now: number): number {
  const latest = new Map<string, PyObject>();
  const refs = new Set<PyJson | undefined>();
  const recent = (row: PyObject): boolean => {
    const at = timeOf(row.get("ts"))?.ms ?? Infinity;
    return at <= now && now - at < DAY;
  };
  for (const row of events) {
    // `_report_entries` keeps no reservation of a filing.
    if (row.get("event") === "filing") continue;
    const exempt = row.get("event") === "dispatch-exempt";
    if (exempt && !row.has("reservation_state") && recent(row)) refs.add(row.get("ref"));
    const at = pyTruthy(row.get("reservation_state") ?? null) ? timeOf(row.get("ts")) : undefined;
    if (at === undefined || at.ms > now) continue;
    const signature = row.get("signature") ?? "";
    if (typeof signature !== "string") deferNow("a reservation signature needs Python");
    latest.set(signature === "" ? `ref ${row.get("ref") as string}` : `cause ${signature}`, row);
  }
  for (const row of latest.values()) {
    const state = row.get("reservation_state");
    if (state === "reserved" && timeOf(row.get("expires_at")) === undefined)
      deferNow("a reservation without an expiry");
    if (row.get("event") === "dispatch-exempt" && state === "confirmed" && recent(row))
      refs.add(row.get("ref"));
  }
  return refs.size;
}

/** What follows the gate and progress lines for a repository without friction, dispatches or filings. */
function quietReport(
  rows: readonly Kept[],
  state: State,
  flagged: boolean,
  { repo, now, full, assets, config, plansDir }: Request,
): string[] {
  // Python finds no date in other text, nor in that of an object, a list or a boolean.
  const after = (stamp: unknown): boolean => {
    if (typeof stamp === "number") deferNow("a timestamp that is not text");
    if (typeof stamp !== "string" || !DIGIT.test(stamp)) return false;
    return Number(rowStampUs(stamp)?.us ?? 0n) > (timeOf(state.cutoff.ts)?.ms ?? Infinity) * 1000;
  };
  const scope = { repo, lastRow: state.cutoff.pos, after };
  const audited = rows.filter((kept) => kept[1]["event"] !== "gate" && unsigned(kept)).values();
  const audit = auditRows(audited, now, full, { repoKey: assets.repoKey, plansDir, scope });
  const since = state.since ?? "";
  if (typeof since !== "string") deferNow("a retro time needs Python");
  const from = since === "" ? "the first row (no retro logged)" : `the retro of ${since}`;
  const bands = config.urgent.join("/");
  const levels =
    bands === ""
      ? "; a retro starts at 3 rows"
      : `, no ${bands}; a retro starts at 3 or any ${bands}`;
  const status = `no retro for ${repo} yet (0 new friction row(s)${levels})`;
  const gates = flagged ? "; review gate clears in the next retro (history --gates)" : "";
  const lead = audit.actions.map((action) => `${action}; `).join("");
  return [
    ...audit.lines,
    `friction: 0 new row(s) for ${repo} since ${from}`,
    ...signatureAdvisories(rows.map(([, row]) => row)),
    `${lead === "" && !flagged ? "ok" : "action"}: ${lead}${status}${gates}`,
  ];
}

/**
 * `show`; `undefined` when it needs more than the rows of `events`. The whole ledger is then read
 * and judged anew, so a row written in between is seen by every part.
 */
function report(request: Request, events?: readonly string[]): string[] | undefined {
  const { repo, now, config, assets } = request;
  const rows = readRows(request.ledger, events);
  const routes = routesOf(assets);
  const state = stateFrom(retroRows(rows).values(), repo, routes);
  const lines: string[] = [];
  const last = timeOf(state.since);
  const plain = rows.map(([, row]) => row);
  const filter = { since: last === undefined ? null : last.ms * 1000, repo, ref: "", routes };
  const flagged = reportGateFriction(gateStats(plain, filter), config, (x) => void lines.push(x));
  const dispatched = eventsOf(rows, repo);
  const exempt = exemptCount(dispatched, now.getTime());
  if (exempt > 0) lines.push(`exempt dispatches: ${exempt} in the last 24 h`);
  const live = liveStart(state, now.getTime());
  if (live) return [...lines, `action: retro already running (started ${live.stamp})`];
  if (state.rows.length + dispatched.length > 0) deferNow("backlog advice needs the ranking");
  return events ? undefined : [...lines, ...quietReport(rows, state, flagged, request)];
}

export function runReport(argv: readonly string[], env: RetroEnv): RetroCommandResult {
  return guarded(() => {
    const request = readRequest(argv, env);
    const lines = report(request, PROGRESS) ?? report(request);
    // Python cannot print a lone surrogate.
    if (lines?.every((line) => line.isWellFormed()) !== true) return deferNow("lone surrogate");
    return handled(0, lines);
  });
}
