// `ledger-check` without `--repair` or `--migrate`: the read-only audit of a single ledger and its
// archives (`ledger_check_cmd` in orch_ledger_reports.py).
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  auditLines,
  auditTime,
  type AuditOptions,
  receiptTtlHours,
  requireDailyDefaults,
} from "../commands/ledger/audit.ts";
import { historyAssets } from "../commands/ledger/history-assets.ts";
import { databaseGuard, requireFreeLock, requirePlainLock } from "../commands/ledger/lock-probe.ts";
import { hasOddArchive, LEDGER_LOCK } from "../commands/ledger/store.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import { requireEmptySandbox } from "./sandbox.ts";
import { deferNow, guarded, handled, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

const LEDGER_CHECK: Spec = {
  command: "ledger-check",
  valued: { "--now": null },
  switches: ["--full"],
  required: [],
};
/**
 * The ledger's folder and audit options, once nothing in it would make Python write, repair or read
 * more: every segment has a canonical name and the active file is not due to rotate. Python takes
 * the writers' lock to decide the latter, so a damaged or held lock defers; with rotation off or no
 * active file it takes none, and neither is checked.
 */
function auditedFolder(
  env: LedgerEnv,
  vars: NonNullable<LedgerEnv["env"]>,
  lock: string,
): { folder: string; options: AuditOptions } {
  requirePlainLock(lock);
  const folder = dirname(lock);
  const guard = databaseGuard(folder);
  const history = historyAssets(env.cwd, env.assetsPath, vars, guard, true);
  const { assets, rotateAt } = history;
  requireDailyDefaults(assets);
  const ttlHours = receiptTtlHours(assets, history.text);
  const real = join(realpathSync(folder), "ledger.jsonl");
  if (hasOddArchive(real)) deferNow("segment name needs Python");
  if (rotateAt > 0 && !isAbsent(real)) {
    requireFreeLock(real + LEDGER_LOCK);
    // As in Python, the size counts once the lock was free: a writer may have grown the file.
    if ((lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt)
      deferNow("ledger needs rotation");
  }
  return {
    folder,
    options: {
      repoKey: (name) => history.repoKey(name),
      ttlHours,
      plansDir: join(folder, "plans"),
    },
  };
}

/**
 * `orch.py ledger-check` with `--now` and `--full` only: the clean read-only audit. Repair,
 * migration, repository scoping and a ledger due to rotate defer. It never writes.
 */
export function runLedgerCheck(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return guarded(() => {
    const flags = parseFlags(LEDGER_CHECK, argv);
    const now = auditTime(text(flags, "--now"));
    const lock = join(dirname(resolve(env.cwd, env.assetsPath)), `ledger.jsonl${LEDGER_LOCK}`);
    // Python's first check of a ledger creates its lock, so without one only an empty folder is decided.
    if (env.env === undefined || isAbsent(lock)) {
      requireEmptySandbox(env);
      return handled(0, ["ok: no ledger gaps found"]);
    }
    // Days are counted in this process's zone, so the caller's `TZ` must match it.
    if (env.env.TZ !== process.env.TZ) deferNow("TZ differs from process TZ");
    const { folder, options } = auditedFolder(env, env.env, lock);
    return handled(0, auditLines(folder, now, flags.has("--full"), options));
  });
}
