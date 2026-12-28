// `ledger-check` without `--repair` or `--migrate`: the read-only audit of a single ledger and its
// archives (`ledger_check_cmd` in orch_ledger_reports.py).
import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  auditLines,
  auditTime,
  type AuditOptions,
  PLAIN_REPO,
  receiptTtlHours,
  requireDailyDefaults,
} from "../commands/ledger/audit.ts";
import { historyAssets } from "../commands/ledger/history-assets.ts";
import {
  databaseGuard,
  ensureLockBeforeRotate,
  requireFreeLock,
  requirePlainLock,
} from "../commands/ledger/lock-probe.ts";
import {
  atomicRewriteSegment,
  hasOddArchive,
  LEDGER_LOCK,
  rolledUp,
  syncDirectory,
  withLedgerLock,
} from "../commands/ledger/store.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { requireEmptySandbox } from "./sandbox.ts";
import { deferNow, guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const LEDGER_CHECK: Spec = {
  command: "ledger-check",
  valued: { "--now": null, "--repo": null },
  switches: ["--full", "--migrate"],
  required: [],
};
/**
 * The ledger's folder and audit options, once nothing in it would make Python write, repair or read
 * more: every segment has a canonical name and the active file is not due to rotate. Python takes
 * the writers' lock to decide the latter, so a damaged or held lock defers; when absent and rotation
 * is due to be checked, the port creates the lock only after the audit succeeds.
 */
function requireWritableDir(dir: string): void {
  try {
    accessSync(dir, constants.W_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS")
      deferNow("ledger directory is not writable");
    throw error;
  }
}

function auditedFolder(
  env: LedgerEnv,
  vars: NonNullable<LedgerEnv["env"]>,
  lock: string,
  lockAbsent: boolean,
  repoArg: string,
  migrate: boolean,
): {
  folder: string;
  real: string;
  rotateAt: number;
  needsLock: boolean;
  hasRepoAliases: boolean;
  options: AuditOptions;
} {
  if (!lockAbsent) requirePlainLock(lock);
  const folder = dirname(lock);
  const guard = databaseGuard(folder);
  const history = historyAssets(env.cwd, env.assetsPath, vars, guard, true);
  const { assets, rotateAt } = history;
  requireDailyDefaults(assets);
  const ttlHours = receiptTtlHours(assets, history.text);
  let repo: string | undefined;
  if (repoArg !== "") {
    if (!PLAIN_REPO.test(repoArg) || history.hasLedgerPolicy === true)
      deferNow("repository scope needs Python");
    repo = history.repoKey(repoArg);
  }
  const real = join(realpathSync(folder), "ledger.jsonl");
  if (hasOddArchive(real)) deferNow("segment name needs Python");
  const hasRepoAliases = history.hasRepoAliases === true;
  // Check writability before any SQLite lock probe when migrating with aliases.
  if (migrate && hasRepoAliases) requireWritableDir(dirname(real));
  const needsLock = rotateAt > 0 && !isAbsent(real);
  if (needsLock) {
    if (!lockAbsent) requireFreeLock(real + LEDGER_LOCK);
    // As in Python, the size counts once the lock was free: a writer may have grown the file.
    if ((lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt)
      deferNow("ledger needs rotation");
  }
  return {
    folder,
    real,
    rotateAt,
    needsLock,
    hasRepoAliases,
    options: {
      repoKey: (name) => history.repoKey(name),
      ttlHours,
      plansDir: join(folder, "plans"),
      ...(repo === undefined ? {} : { repo }),
    },
  };
}

function existsUsage(dir: string): boolean {
  return readdirSync(dir).some(
    (entry) =>
      entry === "ledger.jsonl.usage.jsonl" || entry.startsWith("ledger.jsonl.usage.jsonl.archive-"),
  );
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const isShellSafe = (part: string): boolean => {
  if (part === "") return false;
  for (let i = 0; i < part.length; i++) {
    const ch = part[i] ?? "";
    const ok =
      (ch >= "A" && ch <= "Z") ||
      (ch >= "a" && ch <= "z") ||
      (ch >= "0" && ch <= "9") ||
      "_@%+=:,./-".includes(ch);
    if (!ok) return false;
  }
  return true;
};
const shlexQuote = (part: string): string =>
  part === "" ? "''" : isShellSafe(part) ? part : `'${part.replaceAll("'", "'\"'\"'")}'`;

function migrationRetry(repoArg: string, nowArg: string): string {
  const parts = ["orch.py", "ledger-check", "--migrate"];
  if (repoArg !== "") parts.push("--repo", repoArg);
  if (nowArg !== "") parts.push("--now", nowArg);
  return parts.map(shlexQuote).join(" ");
}

function migrationConflictResult(repoArg: string, nowArg: string): LedgerCommandResult {
  return handled(1, [
    "ledger: ledger changed during alias migration",
    `error: 1 problem(s); action: stop external ledger edits and rerun ${migrationRetry(repoArg, nowArg)}`,
  ]);
}

type SegmentPlan = { path: string; content: string; changed: number };

function segmentFiles(real: string): string[] {
  const dir = dirname(real);
  const name = basename(real);
  return readdirSync(dir)
    .filter((entry) => entry === name || entry.startsWith(`${name}.archive-`))
    .sort()
    .map((entry) => join(dir, entry));
}

function planSegmentRewrite(path: string, repoKey: (name: string) => string): SegmentPlan | string {
  let raw: string;
  try {
    raw = UTF8_DECODER.decode(readFileSync(path));
  } catch {
    return "invalid UTF-8 in ledger segment";
  }
  if (raw.includes("\r")) return "CR line terminator needs Python";
  if (raw !== "" && !raw.endsWith("\n")) return "incomplete trailing line";
  const parts = raw.split("\n");
  let changed = 0;
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i] ?? "";
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return "unparseable JSON line needs Python";
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Record<string, unknown>;
    if (typeof row.repo !== "string") continue;
    const mapped = repoKey(row.repo);
    if (mapped === row.repo) continue;
    row.repo = mapped;
    parts[i] = JSON.stringify(row);
    changed += 1;
  }
  return { path, content: parts.join("\n"), changed };
}

function noopMigrationReason(real: string, repoKey: (name: string) => string): string | undefined {
  if (rolledUp(real)) return "ledger rollup present";
  for (const path of segmentFiles(real)) {
    const plan = planSegmentRewrite(path, repoKey);
    if (typeof plan === "string") return plan;
    if (plan.changed > 0) return "ledger alias rewrite needs Python";
  }
  return undefined;
}

function migrateSegmentsLocked(
  dir: string,
  real: string,
  usage: string,
  repoKey: (name: string) => string,
): number | string {
  if (hasOddArchive(real) || hasOddArchive(usage)) return "segment name needs Python";
  if (rolledUp(real) || rolledUp(usage)) return "ledger rollup present";
  const targets = existsUsage(dir)
    ? [...segmentFiles(real), ...segmentFiles(usage)]
    : segmentFiles(real);
  const plans: SegmentPlan[] = [];
  for (const path of targets) {
    const plan = planSegmentRewrite(path, repoKey);
    if (typeof plan === "string") return plan;
    if (plan.changed > 0) plans.push(plan);
  }
  if (plans.length === 0) return 0;
  let migrated = 0;
  try {
    for (const plan of plans) {
      atomicRewriteSegment(plan.path, plan.content);
      migrated += plan.changed;
    }
    syncDirectory(dirname(real));
  } catch {
    return "ledger write failed during alias migration";
  }
  return migrated;
}

function preflightNoopMigration(
  dir: string,
  real: string,
  repoKey: ((name: string) => string) | undefined,
): void {
  const keyOf = repoKey ?? deferNow("repository key resolver missing");
  requireWritableDir(dirname(real));
  const mainLock = real + LEDGER_LOCK;
  if (!isAbsent(mainLock)) requireFreeLock(mainLock);
  const usage = `${real}.usage.jsonl`;
  const usageLock = usage + LEDGER_LOCK;
  if (!isAbsent(usageLock)) {
    requirePlainLock(usageLock);
    requireFreeLock(usageLock);
  }
  if (hasOddArchive(usage)) deferNow("usage segment name needs Python");
  if (rolledUp(usage)) deferNow("usage rollup present");
  const reason = noopMigrationReason(real, keyOf);
  if (reason !== undefined) deferNow(reason);
  if (existsUsage(dir)) {
    const usageReason = noopMigrationReason(usage, keyOf);
    if (usageReason !== undefined) deferNow(usageReason);
  }
}

/**
 * `orch.py ledger-check` with `--now`, `--full`, `--repo`, and no-op `--migrate`. Repair,
 * alias-rewriting migrations, `--repo-dir`, `--ledger`, and a ledger due to rotate defer. When
 * the writers' lock does not exist yet on an active ledger with rotation enabled, it creates the
 * lock just like Python after confirming the audit itself succeeds.
 */
export function runLedgerCheck(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(LEDGER_CHECK, argv);
    const migrate = flags.has("--migrate");
    const nowArg = text(flags, "--now");
    const now = auditTime(nowArg);
    const repoArg = text(flags, "--repo");
    const folder = dirname(resolve(env.cwd, env.assetsPath));
    const lock = join(folder, `ledger.jsonl${LEDGER_LOCK}`);
    const lockAbsent = isAbsent(lock);
    if (repoArg !== "" && (env.env === undefined || !PLAIN_REPO.test(repoArg)))
      deferNow("repository scope needs Python");
    if (env.env === undefined || (lockAbsent && isAbsent(join(folder, "ledger.jsonl")))) {
      if (repoArg !== "") deferNow("repository scope needs Python");
      requireEmptySandbox(env);
      const ok = ["ok: no ledger gaps found"];
      return handled(0, migrate ? ["migrated: 0 row(s)", ...ok] : ok);
    }
    // Days are counted in this process's zone, so the caller's `TZ` must match it.
    if (env.env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
    const {
      folder: dir,
      real,
      rotateAt,
      needsLock,
      hasRepoAliases,
      options,
    } = auditedFolder(env, env.env, lock, lockAbsent, repoArg, migrate);
    if (migrate && hasRepoAliases) preflightNoopMigration(dir, real, options.repoKey);
    const lines = auditLines(dir, now, flags.has("--full"), options);
    if (needsLock && lockAbsent) ensureLockBeforeRotate(real, real + LEDGER_LOCK, rotateAt);
    if (migrate && hasRepoAliases) {
      const keyOf = options.repoKey ?? deferNow("repository key resolver missing");
      const usage = `${real}.usage.jsonl`;
      const outcome = withLedgerLock(real, () =>
        withLedgerLock(usage, () => migrateSegmentsLocked(dir, real, usage, keyOf)),
      );
      if (typeof outcome === "string") return migrationConflictResult(repoArg, nowArg);
      if (outcome > 0) {
        const migratedLines = auditLines(dir, now, flags.has("--full"), options);
        return handled(0, [`migrated: ${outcome} row(s)`, ...migratedLines]);
      }
    }
    return handled(0, migrate ? ["migrated: 0 row(s)", ...lines] : lines);
  });
}
