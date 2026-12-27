// What `ledger-check` reports about a single ledger: `_ledger_gaps` and `_ledger_daily` in
// orch_ledger_audit.py. Anything Python could answer differently defers.
import { preference, type YamlMap, type YamlValue } from "../../core/entry.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import { entriesOf, retention, type Row } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { deferNow } from "../shared/result.ts";
import { createReceiptScan, receiptTtlHours, rowStampUs } from "./audit-receipts.ts";
import { scopedName, type AuditScope, type Named } from "./audit-scope.ts";
import { snapshotAttempts } from "./audit-snapshots.ts";
import { flagStamp } from "./clock.ts";

export { receiptTtlHours };

/** `REPO_OPTIONAL_EVENTS`: rows no audit looks at. */
export const REPO_OPTIONAL =
  "gate usage quota-sample runtime-evidence capacity identity-correction stalled-tick board-nudge".split(
    " ",
  );
const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];
/** `ledger.daily_*` at the values Python uses when the assets set none. */
const DAILY = { ratio: 0.5, baseline: 20 };
/** Repository names `_repo_key`, `_shown` and `_PATHISH` leave alone; the longest is shown whole. */
const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,49}\Z`);
/** `_suspicious_repo` for a plain name; `unknown` itself is compared in its exact case. */
const SUSPICIOUS = pythonRegex(String.raw`^\.|^t3-[a-f0-9]{6,}\Z|^wt(?:-|\Z)|-[a-f0-9]{8,}\Z`, "i");
const checkLabel = (name: string | undefined, limit: number): void => {
  if (name !== undefined && (name.length > limit || Array.from(name).length !== name.length))
    deferNow("label truncation needs Python");
};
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

const plainName = (row: Row, repoKey: (name: string) => string): Named => {
  const name = repoOf(row);
  return { name, mapped: name === undefined ? undefined : repoKey(name) };
};

const roleOf = ({ role }: Row): string =>
  typeof role === "string" && ROLES.includes(role) ? role : "implementer";

const capped = (items: readonly string[], limit: number, full: boolean): string[] =>
  full || items.length <= limit
    ? [...items]
    : [...items.slice(0, limit), `… ${items.length - limit} more (rerun with --full)`];

const openLabel = (mapped: string | undefined, name: string, role: string): string => {
  if (mapped !== undefined) {
    checkLabel(mapped, 50);
    if (mapped !== pyStrip(mapped) || mapped.includes("/") || mapped.includes("\\"))
      deferNow("alias repo key needs Python");
  }
  return `${mapped ?? "?"}/${name} (${role})`;
};

/** `_ledger_gaps`: each reason with its rows, in order, including optional thread snapshots. */
function gapScan(
  full: boolean,
  keep: Keep,
  repoKey: (name: string) => string,
  plansDir: string | undefined,
  scope?: AuditScope,
) {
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
  const lastRow = scope?.lastRow ?? -1;
  /** The row's repository under the aliases; `tell` hears of a suspicious name. */
  const mappedOf = (row: Row, at: string, tell: typeof note): string | undefined => {
    const { name: repo, mapped } = scope ? scopedName(row.repo, repoKey) : plainName(row, repoKey);
    // A name is judged as stored; only its label was cut.
    if (suspicious(scope && repo !== undefined ? String(row.repo) : repo)) {
      const detail = `${at}: ${repo ?? "<missing or path>"}`;
      if (scope === undefined || mapped === scope.repo) tell("row(s) with suspicious repo", detail);
      else if (suspicious(mapped)) tell("row(s) with unaliased suspicious repo", detail);
    }
    return mapped;
  };
  const add = (pos: number, row: Row): void => {
    const at = `row ${pos + 1}`;
    const fresh = pos > lastRow;
    const tell = fresh ? note : () => undefined;
    const mapped = mappedOf(row, at, tell);
    if (scope !== undefined && mapped !== scope.repo) return;
    const { event, ref } = row;
    if (event !== "select" && event !== "complete") return;
    const role = roleOf(row);
    const name = typeof ref === "string" ? (cleanRef(ref) ?? "item") : "unreferenced item";
    const missing = row.select_missing === true;
    if (missing && event === "complete")
      tell("complete(s) without a select", `${at}: ${name} (${role})`);
    if (typeof ref !== "string" || pyStrip(ref) === "") {
      if (event === "select") tell("select(s) without item ref", at);
      return;
    }
    const key = JSON.stringify([mapped, name, role]);
    if (event === "select") {
      keep(key.length);
      selections.add(key);
      if (!fresh) return;
    }
    let open = opens.get(key);
    if (open === undefined) {
      if (event !== "select") return;
      open = { label: openLabel(mapped, name, role), rows: [] };
      keep(key.length + open.label.length);
      opens.set(key, open);
    }
    if (event === "select") {
      keep(8);
      open.rows.push(pos);
    } else if (!missing && open.rows.pop() !== undefined) keep(-8);
  };
  const done = (): Map<string, Finding> => {
    const active =
      plansDir === undefined
        ? new Map<string, number>()
        : snapshotAttempts(plansDir, selections, repoKey, note, scope);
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
function dropScan(now: Date, keep: Keep, repoKey: (name: string) => string, scope?: AuditScope) {
  const nowUs = BigInt(now.getTime()) * 1000n;
  const nowClock = clockUs(now, nowUs);
  const today = dayOf(now);
  const counts = new Map<string, { total: number[]; friction: number[] }>();
  const add = (row: Row): void => {
    if (row.ts === undefined) return;
    if (scope !== undefined && scopedName(row.repo, repoKey).mapped !== scope.repo) return;
    if (typeof row.ts !== "string") deferNow("row stamp needs Python");
    const parsed = rowStampUs(row.ts);
    if (parsed === undefined) return;
    const { date: at, us } = parsed;
    const age = Math.round((today - dayOf(at)) / 86_400_000);
    if (us > nowUs || age > 1 || clockUs(at, us) > nowClock) return;
    const day = age === 0 ? 1 : 0;
    const repo = scope?.repo ?? plainName(row, repoKey).mapped;
    checkLabel(repo, 80);
    const shared = repo === undefined || suspicious(repo) ? [""] : ["", repo];
    for (const key of scope ? [scope.repo] : shared) {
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
  const differs = (key: string, usual: YamlValue): boolean =>
    (preference(assets, `ledger.daily_${key}`) ?? usual) !== usual;
  if (differs("min_ratio", DAILY.ratio) || differs("min_baseline_rows", DAILY.baseline))
    deferNow("daily thresholds need Python");
  if (differs("timezone", "local")) deferNow("time zone needs Python");
}

export type AuditOptions = {
  repoKey?: (name: string) => string;
  ttlHours?: number;
  plansDir?: string;
};

type Rows = IterableIterator<readonly [pos: number, row: Row]>;
type RowsOptions = AuditOptions & { scope?: AuditScope; keep?: Keep };
type Audit = { lines: string[]; actions: string[] };

/** The gaps and daily drops of `rows`, and the actions they need; of one repository in a `scope`. */
export function auditRows(rows: Rows, now: Date, full: boolean, options: RowsOptions): Audit {
  const { repoKey = (name) => name, plansDir, scope, keep = retention() } = options;
  const gaps = gapScan(full, keep, repoKey, plansDir, scope);
  const daily = dropScan(now, keep, repoKey, scope);
  for (const [pos, row] of rows) {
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
  return { lines, actions };
}

/** The lines `ledger-check` prints for the ledger in `folder`. */
export function auditLines(
  folder: string,
  now: Date,
  full: boolean,
  options: AuditOptions = {},
): string[] {
  const keep = retention();
  const receipts = createReceiptScan(now, options.ttlHours ?? 24, keep);
  function* audited(): Generator<readonly [pos: number, row: Row]> {
    for (const [pos, row] of entriesOf(folder)) {
      receipts.add(pos, row);
      const { event } = row;
      if (typeof event !== "string" || !REPO_OPTIONAL.includes(event)) yield [pos, row];
    }
  }
  const { lines, actions } = auditRows(audited(), now, full, { ...options, keep });
  const receiptFindings = receipts.done();
  lines.push(...capped(receiptFindings, 10, full).map((finding) => `ledger: ${finding}`));
  if (receiptFindings.length > 0)
    actions.push(
      "inspect the listed ledger rows and rerun select with a fresh --run-id for any pending dispatch",
    );
  lines.push(actions.length > 0 ? `action: ${actions.join("; ")}` : "ok: no ledger gaps found");
  if (!lines.every((line) => line.isWellFormed())) deferNow("lone surrogate");
  return lines;
}
