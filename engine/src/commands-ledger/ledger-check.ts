// `ledger-check` without `--repair` or `--migrate`: the read-only audit of a single ledger and its
// archives (`ledger_check_cmd` in orch_ledger_reports.py).
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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
  holdingLockDb,
  requireFreeLock,
  requirePlainLock,
} from "../commands/ledger/lock-probe.ts";
import { hasOddArchive, LEDGER_LOCK } from "../commands/ledger/store.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { requireEmptySandbox } from "./sandbox.ts";
import { deferNow, guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const LEDGER_CHECK: Spec = {
  command: "ledger-check",
  valued: { "--now": null, "--repo": null },
  switches: ["--full"],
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
): { folder: string; real: string; rotateAt: number; needsLock: boolean; options: AuditOptions } {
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
    options: {
      repoKey: (name) => history.repoKey(name),
      ttlHours,
      plansDir: join(folder, "plans"),
      ...(repo === undefined ? {} : { repo }),
    },
  };
}

/**
 * `orch.py ledger-check` with `--now`, `--full`, and `--repo`: the read-only audit. Repair,
 * migration, `--repo-dir`, `--ledger`, and a ledger due to rotate defer. When the writers' lock does
 * not exist yet on an active ledger with rotation enabled, it creates the lock just like Python
 * after confirming the audit itself succeeds.
 */
export function runLedgerCheck(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(LEDGER_CHECK, argv);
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
      return handled(0, ["ok: no ledger gaps found"]);
    }
    // Days are counted in this process's zone, so the caller's `TZ` must match it.
    if (env.env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
    const {
      folder: dir,
      real,
      rotateAt,
      needsLock,
      options,
    } = auditedFolder(env, env.env, lock, lockAbsent, repoArg);
    const lines = auditLines(dir, now, flags.has("--full"), options);
    if (needsLock && lockAbsent) {
      if ((lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt)
        deferNow("ledger needs rotation");
      holdingLockDb(real + LEDGER_LOCK, () => {
        if ((lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt)
          deferNow("ledger needs rotation");
      });
    }
    return handled(0, lines);
  });
}
