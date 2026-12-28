// `ledger-check` without `--repair` or `--migrate`: the read-only audit of a single ledger and its
// archives (`ledger_check_cmd` in orch_ledger_reports.py).
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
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
import { hasOddArchive, LEDGER_LOCK, rolledUp, withLedgerLock } from "../commands/ledger/store.ts";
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
function auditedFolder(
  env: LedgerEnv,
  vars: NonNullable<LedgerEnv["env"]>,
  lock: string,
  lockAbsent: boolean,
  repoArg: string,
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
    hasRepoAliases: history.hasRepoAliases === true,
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

function checkNoopMigration(real: string, repoKey: (name: string) => string): void {
  if (rolledUp(real)) deferNow("ledger rollup present");
  const dir = dirname(real);
  const name = basename(real);
  const files = readdirSync(dir)
    .filter((entry) => entry === name || entry.startsWith(`${name}.archive-`))
    .sort();
  for (const entry of files) {
    let raw: string;
    try {
      raw = UTF8_DECODER.decode(readFileSync(join(dir, entry)));
    } catch {
      deferNow("invalid UTF-8 in ledger segment");
    }
    if (raw.includes("\r")) deferNow("CR line terminator needs Python");
    if (raw !== "" && !raw.endsWith("\n")) deferNow("incomplete trailing line");
    for (const line of raw.split("\n")) {
      if (line === "" || line === "\r") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        deferNow("unparseable JSON line needs Python");
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const repo = (parsed as Record<string, unknown>).repo;
      if (typeof repo === "string" && repoKey(repo) !== repo)
        deferNow("ledger alias rewrite needs Python");
    }
  }
}

function preflightNoopMigration(
  dir: string,
  real: string,
  repoKey: ((name: string) => string) | undefined,
): void {
  const keyOf = repoKey ?? deferNow("repository key resolver missing");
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
  checkNoopMigration(real, keyOf);
  if (existsUsage(dir)) checkNoopMigration(usage, keyOf);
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
    const now = auditTime(text(flags, "--now"));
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
    } = auditedFolder(env, env.env, lock, lockAbsent, repoArg);
    if (migrate && hasRepoAliases) preflightNoopMigration(dir, real, options.repoKey);
    const lines = auditLines(dir, now, flags.has("--full"), options);
    if (needsLock && lockAbsent) ensureLockBeforeRotate(real, real + LEDGER_LOCK, rotateAt);
    if (migrate && hasRepoAliases) {
      if (lockAbsent && !needsLock) withLedgerLock(real, () => undefined);
      withLedgerLock(`${real}.usage.jsonl`, () => undefined);
    }
    return handled(0, migrate ? ["migrated: 0 row(s)", ...lines] : lines);
  });
}
