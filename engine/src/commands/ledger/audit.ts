// What `ledger-check` reports about a single ledger: `_ledger_gaps` and `_ledger_daily` in
// orch_ledger_audit.py. Anything Python could answer differently defers.
import { preference, type YamlMap } from "../../core/entry.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import { entriesOf, retention, type Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { deferNow } from "../shared/result.ts";
import { flagStamp } from "./clock.ts";

/** `REPO_OPTIONAL_EVENTS`: rows no audit looks at. */
const REPO_OPTIONAL =
  "gate usage quota-sample runtime-evidence capacity identity-correction stalled-tick board-nudge".split(
    " ",
  );
const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];
/** `ledger.daily_*` at the values Python uses when the assets set none. */
const DAILY = { ratio: 0.5, baseline: 20 };
/** Repository names `_repo_key`, `_shown` and `_PATHISH` leave alone; the longest is shown whole. */
const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,49}\Z`);
/** `_suspicious_repo` for a plain name; `unknown` itself is compared in its exact case. */
const SUSPICIOUS = pythonRegex(String.raw`^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`, "i");
/** A reason's rows: their number, and the details the report shows. */
type Finding = { count: number; shown: string[] };
type Keep = (chars: number) => void;

const suspicious = (repo: string | undefined): boolean =>
  repo === undefined || repo === "unknown" || SUSPICIOUS.test(repo);

/** The row's repository; `undefined` when it has none Python could name. */
function repoOf(row: Row): string | undefined {
  if (typeof row.repo !== "string") return undefined;
  return PLAIN_REPO.test(row.repo) ? row.repo : deferNow("repository name needs Python");
}

const roleOf = ({ role }: Row): string =>
  typeof role === "string" && ROLES.includes(role) ? role : "implementer";

const capped = (items: readonly string[], limit: number, full: boolean): string[] =>
  full || items.length <= limit
    ? [...items]
    : [...items.slice(0, limit), `… ${items.length - limit} more (rerun with --full)`];

/** `_ledger_gaps` over a ledger without thread snapshots: each reason with its rows, in order. */
function gapScan(full: boolean, keep: Keep) {
  const opens = new Map<string, { label: string; rows: number[] }>();
  const findings = new Map<string, Finding>();
  const note = (reason: string, detail: string): void => {
    let found = findings.get(reason);
    if (found === undefined) findings.set(reason, (found = { count: 0, shown: [] }));
    found.count++;
    if (!full && found.shown.length > 0) return;
    keep(detail.length);
    found.shown.push(detail);
  };
  const add = (pos: number, row: Row): void => {
    const at = `row ${pos + 1}`;
    const repo = repoOf(row);
    if (suspicious(repo))
      note("row(s) with suspicious repo", `${at}: ${repo ?? "<missing or path>"}`);
    const { event, ref } = row;
    if (event !== "select" && event !== "complete") return;
    const role = roleOf(row);
    const name = typeof ref === "string" ? (cleanRef(ref) ?? "item") : "unreferenced item";
    const missing = row.select_missing === true;
    if (missing && event === "complete")
      note("complete(s) without a select", `${at}: ${name} (${role})`);
    if (typeof ref !== "string" || pyStrip(ref) === "") {
      if (event === "select") note("select(s) without item ref", at);
      return;
    }
    const key = JSON.stringify([repo, name, role]);
    let open = opens.get(key);
    if (open === undefined) {
      if (event !== "select") return;
      open = { label: `${repo ?? "?"}/${name} (${role})`, rows: [] };
      keep(key.length + open.label.length);
      opens.set(key, open);
    }
    if (event === "select") {
      keep(8);
      open.rows.push(pos);
    } else if (!missing && open.rows.pop() !== undefined) keep(-8);
  };
  const done = (): Map<string, Finding> => {
    for (const { label, rows } of opens.values())
      for (const pos of rows) note("select(s) without complete", `row ${pos + 1}: ${label}`);
    return findings;
  };
  return { add, done };
}

const dayOf = (at: Date): number => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate());
const clockOf = (at: Date): number =>
  ((at.getHours() * 60 + at.getMinutes()) * 60 + at.getSeconds()) * 1000 + at.getMilliseconds();

/** `_ledger_daily` in the local zone: today's rows against yesterday's up to the same time. */
function dropScan(now: Date, keep: Keep) {
  const today = dayOf(now);
  const counts = new Map<string, { total: number[]; friction: number[] }>();
  const add = (row: Row): void => {
    if (row.ts === undefined) return;
    if (typeof row.ts !== "string") deferNow("row stamp needs Python");
    const at = new Date(flagStamp(row.ts));
    const age = Math.round((today - dayOf(at)) / 86_400_000);
    if (at.getTime() > now.getTime() || age > 1 || clockOf(at) > clockOf(now)) return;
    const day = age === 0 ? 1 : 0;
    const repo = repoOf(row);
    for (const key of repo === undefined || suspicious(repo) ? [""] : ["", repo]) {
      let count = counts.get(key);
      if (count === undefined) {
        keep(key.length);
        counts.set(key, (count = { total: [0, 0], friction: [0, 0] }));
      }
      count.total[day] = (count.total[day] ?? 0) + 1;
      if (row.event === "friction") count.friction[day] = (count.friction[day] ?? 0) + 1;
    }
  };
  const done = (): string[] =>
    [...counts.keys()].sort().flatMap((name) =>
      (["total", "friction"] as const).flatMap((kind) => {
        const [old = 0, fresh = 0] = counts.get(name)?.[kind] ?? [];
        return old >= DAILY.baseline && fresh < old * DAILY.ratio
          ? [`daily ${kind} drop for ${name || "all repos"}: ${old} -> ${fresh} at the same cutoff`]
          : [];
      }),
    );
  return { add, done };
}

/** The audit's clock: `--now`, or the wall clock. */
export const auditTime = (given: string): Date =>
  given === "" ? new Date() : new Date(flagStamp(given));

/** The daily counts are ported at Python's own thresholds, in the local zone. */
export function requireDailyDefaults(assets: YamlMap): void {
  for (const key of ["ratio", "baseline_rows"])
    if (preference(assets, `ledger.daily_min_${key}`) !== undefined)
      deferNow("daily thresholds need Python");
  if (preference(assets, "ledger.daily_timezone") !== undefined) deferNow("time zone needs Python");
}

/** The lines `ledger-check` prints for the ledger in `folder`. */
export function auditLines(folder: string, now: Date, full: boolean): string[] {
  const keep = retention();
  const gaps = gapScan(full, keep);
  const daily = dropScan(now, keep);
  for (const [pos, row] of entriesOf(folder)) {
    const { event } = row;
    if (event === "select-receipt" || row.worker_run !== undefined)
      deferNow("selection receipts need Python");
    if (typeof event === "string" && REPO_OPTIONAL.includes(event)) continue;
    gaps.add(pos, row);
    daily.add(row);
  }
  const findings = [...gaps.done()];
  const drops = daily.done();
  const lines = findings.flatMap(([reason, { count, shown }]) => [
    `ledger: ${count} ${reason}`,
    ...(full || count <= 1 ? shown : [...shown, `… ${count - 1} more (rerun with --full)`]).map(
      (row) => `  ${row}`,
    ),
  ]);
  lines.push(...capped(drops, 10, full).map((drop) => `ledger: ${drop}`));
  const count = findings.reduce((sum, [, found]) => sum + found.count, 0);
  const actions: string[] = [];
  if (count > 0)
    actions.push(
      `backfill ${count} ledger gap(s) and map suspicious names via preferences.ledger.repo_aliases`,
    );
  if (drops.length > 0) actions.push(`investigate ${drops.length} daily ledger drop(s)`);
  lines.push(actions.length > 0 ? `action: ${actions.join("; ")}` : "ok: no ledger gaps found");
  if (!lines.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  return lines;
}
