// `ledger-check` without `--repair`: the read-only audit and optional `--migrate` alias rewrite
// (`ledger_check_cmd` in orch_ledger_reports.py).
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  auditLines,
  auditTime,
  type AuditOptions,
  PLAIN_REPO,
  receiptTtlHours,
  REPO_OPTIONAL,
  requireDailyDefaults,
} from "../commands/ledger/audit.ts";
import { historyAssets } from "../commands/ledger/history-assets.ts";
import {
  databaseGuard,
  ensureLockBeforeRotate,
  requireFreeLock,
  requirePlainLock,
} from "../commands/ledger/lock-probe.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import {
  hasOddArchive,
  LEDGER_LOCK,
  migrateLedger,
  migrateRetryCommand,
  preflightMigrateContext,
  projectedActiveSize,
  type MigrateHooks,
} from "./ledger-migrate.ts";
import { requireEmptySandbox } from "./sandbox.ts";
import { deferNow, guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const LEDGER_CHECK: Spec = {
  command: "ledger-check",
  valued: { "--now": null, "--repo": null },
  switches: ["--full", "--migrate"],
  required: [],
};

function loadCheckContext(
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
  aliases: ReadonlyMap<string, string>;
  options: AuditOptions;
} {
  if (!lockAbsent && !migrate) requirePlainLock(lock);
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
  const aliases = migrate ? preflightMigrateContext(real, assets) : new Map<string, string>();
  return {
    folder,
    real,
    rotateAt,
    aliases,
    options: {
      repoKey: (name) => history.repoKey(name),
      ttlHours,
      plansDir: join(folder, "plans"),
      ...(repo === undefined ? {} : { repo }),
    },
  };
}

function checkRotationLock(real: string, rotateAt: number, lockAbsent: boolean): boolean {
  const needsLock = rotateAt > 0 && !isAbsent(real);
  if (needsLock) {
    if (!lockAbsent) {
      requirePlainLock(real + LEDGER_LOCK);
      requireFreeLock(real + LEDGER_LOCK);
    }
    // As in Python, the size counts once the lock was free: a writer may have grown the file.
    if ((lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt)
      deferNow("ledger needs rotation");
  }
  return needsLock;
}

function checkSizeLimit(real: string, rotateAt: number): void {
  if (rotateAt > 0 && (lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt)
    deferNow("ledger needs rotation");
}

function runMigrateStep(
  dir: string,
  real: string,
  rotateAt: number,
  aliases: ReadonlyMap<string, string>,
  now: Date,
  full: boolean,
  options: AuditOptions,
  retryCommand: string,
  migrateHooks: MigrateHooks | undefined,
): { ok: true; migratedRan: boolean; line: string } | { ok: false; lines: readonly string[] } {
  checkSizeLimit(real, rotateAt);
  if (aliases.size === 0) return { ok: true, migratedRan: false, line: "migrated: 0 row(s)" };
  // Preflight alias target auditability, ledger auditability, and size before locking/writing (F3a/F3b).
  for (const target of aliases.values()) {
    if (!PLAIN_REPO.test(target)) deferNow("repository name needs Python");
  }
  auditLines(dir, now, full, options);
  if (rotateAt > 0 && projectedActiveSize(real, aliases, rotateAt) >= rotateAt)
    deferNow("ledger needs rotation");
  const result = migrateLedger(
    real,
    aliases,
    retryCommand,
    migrateHooks,
    rotateAt,
    (repo, event) =>
      (typeof event === "string" && REPO_OPTIONAL.includes(event)) || PLAIN_REPO.test(repo),
  );
  if (!result.ok) return { ok: false, lines: result.lines };
  return { ok: true, migratedRan: true, line: `migrated: ${result.migrated} row(s)` };
}

/**
 * `orch.py ledger-check` with `--now`, `--full`, `--repo`, and `--migrate`.
 * Repair, `--repo-dir`, `--ledger`, and a ledger due to rotate defer.
 */
export function runLedgerCheck(
  argv: readonly string[],
  env: LedgerEnv,
  migrateHooks?: MigrateHooks,
): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(LEDGER_CHECK, argv);
    const nowArg = text(flags, "--now");
    const now = auditTime(nowArg);
    const repoArg = text(flags, "--repo");
    const migrate = flags.has("--migrate");
    const folder = dirname(resolve(env.cwd, env.assetsPath));
    const lock = join(folder, `ledger.jsonl${LEDGER_LOCK}`);
    const lockAbsent = isAbsent(lock);
    if (repoArg !== "" && (env.env === undefined || !PLAIN_REPO.test(repoArg)))
      deferNow("repository scope needs Python");
    if (env.env === undefined || (lockAbsent && isAbsent(join(folder, "ledger.jsonl")))) {
      if (repoArg !== "") deferNow("repository scope needs Python");
      requireEmptySandbox(env);
      const out = migrate
        ? ["migrated: 0 row(s)", "ok: no ledger gaps found"]
        : ["ok: no ledger gaps found"];
      return handled(0, out);
    }
    // Days are counted in this process's zone, so the caller's `TZ` must match it.
    if (env.env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
    const {
      folder: dir,
      real,
      rotateAt,
      aliases,
      options,
    } = loadCheckContext(env, env.env, lock, lockAbsent, repoArg, migrate);
    const full = flags.has("--full");
    const prefix: string[] = [];
    let migratedRan = false;
    if (migrate) {
      const step = runMigrateStep(
        dir,
        real,
        rotateAt,
        aliases,
        now,
        full,
        options,
        migrateRetryCommand(repoArg, nowArg, real),
        migrateHooks,
      );
      if (!step.ok) return handled(1, [...step.lines]);
      prefix.push(step.line);
      migratedRan = step.migratedRan;
    }
    const lockNowAbsent = isAbsent(real + LEDGER_LOCK);
    let needsLock = false;
    if (migratedRan) checkSizeLimit(real, rotateAt);
    else needsLock = checkRotationLock(real, rotateAt, lockNowAbsent);
    const lines = auditLines(dir, now, full, options);
    if (needsLock && lockNowAbsent) ensureLockBeforeRotate(real, real + LEDGER_LOCK, rotateAt);
    return handled(0, [...prefix, ...lines]);
  });
}
