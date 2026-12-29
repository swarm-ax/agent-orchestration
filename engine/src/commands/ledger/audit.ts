// What `ledger-check` reports about a single ledger: `_ledger_gaps` and `_ledger_daily` in
// orch_ledger_audit.py. Anything Python could answer differently defers.
import { preference, type YamlMap } from "../../core/entry.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import { parseEntryLine, retention, type Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { deferNow } from "../shared/result.ts";
import { createReceiptScan, receiptTtlHours, rowStampUs } from "./audit-receipts.ts";
import { snapshotAttempts } from "./audit-snapshots.ts";
import { flagStamp } from "./clock.ts";
import { ledgerLines } from "./reader.ts";

export { receiptTtlHours };

/** `REPO_OPTIONAL_EVENTS`: rows no audit looks at. */
const REPO_OPTIONAL =
  "gate usage quota-sample runtime-evidence capacity identity-correction stalled-tick board-nudge".split(
    " ",
  );
const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];
/** `ledger.daily_*` at the values Python uses when the assets set none. */
const DAILY = { ratio: 0.5, baseline: 20 };
/** Repository names `_repo_key`, `_shown` and `_PATHISH` leave alone; the longest is shown whole. */
export const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,49}\Z`);
/** Repository names `_repo_key` and `_PATHISH` leave alone; `_shown` truncates long ones. */
const AUDIT_REPO = pythonRegex(String.raw`^[A-Za-z0-9_-][A-Za-z0-9._-]*\Z`);
/** `_suspicious_repo` for a plain name; `unknown` itself is compared in its exact case. */
const SUSPICIOUS = pythonRegex(String.raw`^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`, "i");
/** `_shown(name, limit)`: cut by Unicode code points with an ellipsis when over `limit`. */
const shown = (name: string, limit: number): string => {
  if (name.length <= limit) return name;
  const chars = Array.from(name);
  return chars.length <= limit ? name : `${chars.slice(0, limit - 1).join("")}…`;
};
/** A reason's rows: their number, and the details the report shows. */
type Finding = { count: number; shown: string[] };
type Keep = (chars: number) => void;

const suspicious = (repo: string | undefined): boolean =>
  repo === undefined || repo === "unknown" || SUSPICIOUS.test(repo);

/** The row's repository; `undefined` when it has none Python could name. */
function repoOf(row: Row): string | undefined {
  if (typeof row.repo !== "string") return undefined;
  return AUDIT_REPO.test(row.repo) ? row.repo : deferNow("repository name needs Python");
}

const roleOf = ({ role }: Row): string =>
  typeof role === "string" && ROLES.includes(role) ? role : "implementer";

/** Where the previous retro ended: its row, and whether a closed thread was seen after it. */
export type Cutoff = { row?: number; recent?: (stamp: unknown) => boolean };

export const capped = (items: readonly string[], limit: number, full: boolean): string[] =>
  full || items.length <= limit
    ? [...items]
    : [...items.slice(0, limit), `… ${items.length - limit} more (rerun with --full)`];

const openLabel = (mapped: string | undefined, name: string, role: string): string => {
  if (mapped !== undefined) {
    if (mapped !== pyStrip(mapped) || mapped.includes("/") || mapped.includes("\\"))
      deferNow("alias repo key needs Python");
  }
  return `${mapped === undefined ? "?" : shown(mapped, 50)}/${name} (${role})`;
};

/** `_ledger_gaps`: each reason with its rows, in order, including optional thread snapshots. */
function gapScan(
  full: boolean,
  keep: Keep,
  repoKey: (name: string) => string,
  snapshotRepo: (name: string) => string,
  plansDir: string | undefined,
  filterRepo?: string,
  since: Cutoff = {},
) {
  const last = since.row ?? -1;
  const opens = new Map<string, { label: string; rows: number[] }>();
  const selections = new Set<string>();
  const findings = new Map<string, Finding>();
  const note = (reason: string, detail: string): void => {
    let found = findings.get(reason);
    if (found === undefined) findings.set(reason, (found = { count: 0, shown: [] }));
    found.count++;
    if (!full && found.shown.length > 0) return;
    keep(detail.length);
    found.shown.push(detail);
  };
  const noteSuspicious = (
    at: string,
    repo: string | undefined,
    mapped: string | undefined,
  ): void => {
    if (!suspicious(repo)) return;
    const detail = `${at}: ${repo === undefined ? "<missing or path>" : shown(repo, 50)}`;
    if (filterRepo === undefined || mapped === filterRepo)
      note("row(s) with suspicious repo", detail);
    else if (suspicious(mapped)) note("row(s) with unaliased suspicious repo", detail);
  };
  const trackAttempt = (
    pos: number,
    event: "select" | "complete",
    mapped: string | undefined,
    name: string,
    role: string,
    missing: boolean,
  ): void => {
    const key = JSON.stringify([mapped, name, role]);
    if (event === "select") {
      keep(key.length);
      selections.add(key);
    }
    let open = opens.get(key);
    if (open === undefined) {
      if (event !== "select" || pos <= last) return;
      open = { label: openLabel(mapped, name, role), rows: [] };
      keep(key.length + open.label.length);
      opens.set(key, open);
    }
    if (event === "select") {
      keep(8);
      open.rows.push(pos);
    } else if (!missing && open.rows.pop() !== undefined) keep(-8);
  };
  const add = (pos: number, row: Row): void => {
    const at = `row ${pos + 1}`;
    const repo = repoOf(row);
    const mapped = repo === undefined ? undefined : repoKey(repo);
    if (pos > last) noteSuspicious(at, repo, mapped);
    if (filterRepo !== undefined && mapped !== filterRepo) return;
    const { event, ref } = row;
    if (event !== "select" && event !== "complete") return;
    const role = roleOf(row);
    const name = typeof ref === "string" ? (cleanRef(ref) ?? "item") : "unreferenced item";
    const missing = row.select_missing === true;
    if (missing && event === "complete" && pos > last)
      note("complete(s) without a select", `${at}: ${name} (${role})`);
    if (typeof ref !== "string" || pyStrip(ref) === "") {
      if (event === "select" && pos > last) note("select(s) without item ref", at);
      return;
    }
    trackAttempt(pos, event, mapped, name, role, missing);
  };
  const done = (): Map<string, Finding> => {
    const active =
      plansDir === undefined
        ? new Map<string, number>()
        : snapshotAttempts(plansDir, selections, snapshotRepo, note, filterRepo, since.recent);
    for (const [key, { label, rows }] of Array.from(opens)) {
      const orphaned = Math.max(0, rows.length - (active.get(key) ?? 0));
      for (let i = 0; i < orphaned; i++) {
        const pos = rows[i];
        if (pos !== undefined) note("select(s) without complete", `row ${pos + 1}: ${label}`);
      }
    }
    return findings;
  };
  return { add, done };
}

const dayOf = (at: Date): number => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate());
const clockUs = (at: Date, us: bigint): bigint =>
  BigInt((at.getHours() * 60 + at.getMinutes()) * 60 + at.getSeconds()) * 1_000_000n +
  (((us % 1_000_000n) + 1_000_000n) % 1_000_000n);

/** `_ledger_daily` in the local zone: today's rows against yesterday's up to the same time. */
function dropScan(now: Date, keep: Keep, repoKey: (name: string) => string, filterRepo?: string) {
  const nowUs = BigInt(now.getTime()) * 1000n;
  const nowClock = clockUs(now, nowUs);
  const today = dayOf(now);
  const counts = new Map<string, { total: number[]; friction: number[] }>();
  const add = (row: Row): void => {
    if (row.ts === undefined) return;
    if (typeof row.ts !== "string") deferNow("row stamp needs Python");
    const parsed = rowStampUs(row.ts);
    if (parsed === undefined) return;
    const { date: at, us } = parsed;
    const age = Math.round((today - dayOf(at)) / 86_400_000);
    if (us > nowUs || age > 1 || clockUs(at, us) > nowClock) return;
    const day = age === 0 ? 1 : 0;
    const raw = repoOf(row);
    const repo = raw === undefined ? undefined : repoKey(raw);
    if (filterRepo !== undefined && repo !== filterRepo) return;
    const keys =
      filterRepo !== undefined
        ? [filterRepo]
        : repo === undefined || suspicious(repo)
          ? [""]
          : ["", repo];
    for (const key of keys) {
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
          ? [
              `daily ${kind} drop for ${shown(name || "all repos", 80)}: ${old} -> ${fresh} at the same cutoff`,
            ]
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

export type AuditOptions = {
  repoKey?: (name: string) => string;
  snapshotRepo?: (name: string) => string;
  ttlHours?: number;
  plansDir?: string;
  repo?: string;
};

const gapLines = (findings: readonly [string, Finding][], full: boolean): string[] =>
  findings.flatMap(([reason, { count, shown: details }]) => [
    `ledger: ${count} ${reason}`,
    ...(full || count <= 1 ? details : [...details, `… ${count - 1} more (rerun with --full)`]).map(
      (row) => `  ${row}`,
    ),
  ]);

const dropLines = (drops: readonly string[], full: boolean): string[] =>
  capped(drops, 10, full).map((drop) => `ledger: ${drop}`);

function auditActions(findings: readonly [string, Finding][], drops: readonly string[]): string[] {
  const count = findings.reduce((sum, [, found]) => sum + found.count, 0);
  const actions: string[] = [];
  if (count > 0)
    actions.push(
      `backfill ${count} ledger gap(s) and map suspicious names via preferences.ledger.repo_aliases`,
    );
  if (drops.length > 0) actions.push(`investigate ${drops.length} daily ledger drop(s)`);
  return actions;
}

/** `_report_ledger_gaps` and `_report_ledger_drops` over rows a report already read. */
export function reportAudit(
  entries: readonly (readonly [number, Row])[],
  now: Date,
  options: {
    repo: string;
    repoKey: (name: string) => string;
    snapshotRepo: (name: string) => string;
    plansDir: string;
    since: Cutoff;
  },
): { lines: string[]; action: string } {
  const keep = retention();
  const { repo, repoKey, snapshotRepo, plansDir, since } = options;
  const gaps = gapScan(false, keep, repoKey, snapshotRepo, plansDir, repo, since);
  const daily = dropScan(now, keep, repoKey, repo);
  for (const [pos, row] of entries) {
    const { event } = row;
    if (typeof event === "string" && REPO_OPTIONAL.includes(event)) continue;
    gaps.add(pos, row);
    daily.add(row);
  }
  const findings = [...gaps.done()];
  const drops = daily.done();
  return {
    lines: [...gapLines(findings, false), ...dropLines(drops, false)],
    action: auditActions(findings, drops).join("; "),
  };
}

/** The lines `ledger-check` prints for the ledger in `folder`. */
export function auditLines(
  ledger: string,
  now: Date,
  full: boolean,
  options: AuditOptions = {},
): string[] {
  const keep = retention();
  const repoKey = options.repoKey ?? ((name) => name);
  const filterRepo = options.repo;
  const gaps = gapScan(
    full,
    keep,
    repoKey,
    options.snapshotRepo ?? ((name) => name),
    options.plansDir,
    filterRepo,
  );
  const daily = dropScan(now, keep, repoKey, filterRepo);
  const receipts = createReceiptScan(
    now,
    options.ttlHours ?? 24,
    keep,
    filterRepo === undefined
      ? undefined
      : (row) => {
          const name = repoOf(row);
          return name !== undefined && repoKey(name) === filterRepo;
        },
  );
  for (const { pos, text } of ledgerLines(ledger)) {
    const row = parseEntryLine(text, false);
    if (row === undefined) continue;
    receipts.add(pos, row);
    const { event } = row;
    if (typeof event === "string" && REPO_OPTIONAL.includes(event)) continue;
    gaps.add(pos, row);
    daily.add(row);
  }
  const findings = [...gaps.done()];
  const drops = daily.done();
  const receiptFindings = receipts.done();
  const lines = [...gapLines(findings, full), ...dropLines(drops, full)];
  lines.push(...capped(receiptFindings, 10, full).map((finding) => `ledger: ${finding}`));
  const actions = auditActions(findings, drops);
  if (receiptFindings.length > 0)
    actions.push(
      "inspect the listed ledger rows and rerun select with a fresh --run-id for any pending dispatch",
    );
  lines.push(actions.length > 0 ? `action: ${actions.join("; ")}` : "ok: no ledger gaps found");
  if (!lines.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  return lines;
}
