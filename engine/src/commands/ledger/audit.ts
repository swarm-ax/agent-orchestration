// What `ledger-check` reports about a single ledger: `_ledger_gaps` and `_ledger_daily` in
// orch_ledger_audit.py. Anything Python could answer differently defers.
import { lstatSync } from "node:fs";

import { preference, spawnTextExec, type YamlMap } from "../../core/entry.ts";
import { strip as pyStrip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { flagStamp } from "./clock.ts";
import { entriesOf, type Row } from "./history-rows.ts";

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
type Entries = readonly (readonly [pos: number, row: Row])[];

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
function gapsOf(entries: Entries): Map<string, string[]> {
  const opens = new Map<string, { label: string; rows: number[] }>();
  const findings = new Map<string, string[]>();
  const note = (reason: string, detail: string): void => {
    findings.set(reason, [...(findings.get(reason) ?? []), detail]);
  };
  for (const [pos, row] of entries) {
    const at = `row ${pos + 1}`;
    const repo = repoOf(row);
    if (suspicious(repo))
      note("row(s) with suspicious repo", `${at}: ${repo ?? "<missing or path>"}`);
    const { event, ref } = row;
    if (event !== "select" && event !== "complete") continue;
    const role = roleOf(row);
    const name = typeof ref === "string" ? (cleanRef(ref) ?? "item") : "unreferenced item";
    const missing = row.select_missing === true;
    if (missing && event === "complete")
      note("complete(s) without a select", `${at}: ${name} (${role})`);
    if (typeof ref !== "string" || pyStrip(ref) === "") {
      if (event === "select") note("select(s) without item ref", at);
      continue;
    }
    const key = JSON.stringify([repo, name, role]);
    const open = opens.get(key) ?? { label: `${repo ?? "?"}/${name} (${role})`, rows: [] };
    if (event === "select") {
      open.rows.push(pos);
      opens.set(key, open);
    } else if (!missing) open.rows.pop();
  }
  for (const { label, rows } of opens.values())
    for (const pos of rows) note("select(s) without complete", `row ${pos + 1}: ${label}`);
  return findings;
}

const dayOf = (at: Date): number => Date.UTC(at.getFullYear(), at.getMonth(), at.getDate());
const clockOf = (at: Date): number =>
  ((at.getHours() * 60 + at.getMinutes()) * 60 + at.getSeconds()) * 1000 + at.getMilliseconds();

/** `_ledger_daily` in the local zone: today's rows against yesterday's up to the same time. */
function dropsOf(entries: Entries, now: Date): string[] {
  const today = dayOf(now);
  const counts = new Map<string, { total: number[]; friction: number[] }>();
  for (const [, row] of entries) {
    if (row.ts === undefined) continue;
    if (typeof row.ts !== "string") deferNow("row stamp needs Python");
    const at = new Date(flagStamp(row.ts));
    const age = Math.round((today - dayOf(at)) / 86_400_000);
    if (at.getTime() > now.getTime() || age > 1 || clockOf(at) > clockOf(now)) continue;
    const day = age === 0 ? 1 : 0;
    const repo = repoOf(row);
    for (const key of repo === undefined || suspicious(repo) ? [""] : ["", repo]) {
      const count = counts.get(key) ?? { total: [0, 0], friction: [0, 0] };
      counts.set(key, count);
      count.total[day] = (count.total[day] ?? 0) + 1;
      if (row.event === "friction") count.friction[day] = (count.friction[day] ?? 0) + 1;
    }
  }
  return [...counts.keys()].sort().flatMap((name) =>
    (["total", "friction"] as const).flatMap((kind) => {
      const [old = 0, fresh = 0] = counts.get(name)?.[kind] ?? [];
      return old >= DAILY.baseline && fresh < old * DAILY.ratio
        ? [`daily ${kind} drop for ${name || "all repos"}: ${old} -> ${fresh} at the same cutoff`]
        : [];
    }),
  );
}

const PROBE_MS = 5_000;
/**
 * What `_open_lock_db` requires of an existing lock, read without locking or writing. The header must
 * not name WAL mode, which Python would rewrite and an immutable connection does not report.
 */
const PROBE = `
import pathlib, sqlite3, sys
path = pathlib.Path(sys.argv[1])
with path.open("rb") as stream:
    header = stream.read(20)
db = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
ask = lambda sql: db.execute(sql).fetchall()
if (header[18:] == b"\\x01\\x01" and ask("PRAGMA user_version") == [(1,)]
        and ask("SELECT id FROM guard") == [(1,)] and ask("PRAGMA integrity_check") == [("ok",)]):
    print("intact")
`;

/**
 * Defers unless Python could take the writers' lock at `path` as it is. The file is opened only by a
 * child: closing any descriptor of it here would drop the POSIX locks of a writer in this process.
 */
export function requireIntactLock(
  path: string,
  vars: Readonly<Record<string, string | undefined>>,
): void {
  const info = lstatSync(path);
  const usable = info.isFile() && (info.mode & 0o677) === 0o600 && info.nlink === 1;
  if (
    !usable ||
    info.uid !== process.getuid?.() ||
    ["-journal", "-wal", "-shm"].some((suffix) => !isAbsent(path + suffix))
  )
    deferNow("ledger lock needs Python");
  const probe = spawnTextExec({
    file: "python3",
    args: ["-I", "-c", PROBE, path],
    cwd: "/",
    env: { PATH: vars.PATH ?? "" },
    input: new Uint8Array(),
    timeoutMs: PROBE_MS,
  });
  if (
    probe.kind !== "exit" ||
    probe.status !== 0 ||
    new TextDecoder().decode(probe.stdout) !== "intact\n"
  )
    deferNow("ledger lock needs Python");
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
  const all = entriesOf(folder);
  if (all.some(([, row]) => row.event === "select-receipt" || row.worker_run !== undefined))
    deferNow("selection receipts need Python");
  const entries = all.filter(
    ([, { event }]) => typeof event !== "string" || !REPO_OPTIONAL.includes(event),
  );
  const gaps = gapsOf(entries);
  const drops = dropsOf(entries, now);
  const lines = [...gaps].flatMap(([reason, rows]) => [
    `ledger: ${rows.length} ${reason}`,
    ...capped(rows, 1, full).map((row) => `  ${row}`),
  ]);
  lines.push(...capped(drops, 10, full).map((drop) => `ledger: ${drop}`));
  const count = [...gaps.values()].reduce((sum, rows) => sum + rows.length, 0);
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
