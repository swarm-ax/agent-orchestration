// `ledger-check` without `--repair` or `--migrate`: the read-only audit of a single ledger and its
// archives (`ledger_check_cmd` in orch_ledger_reports.py).
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { auditLines, auditTime, requireDailyDefaults } from "../commands/ledger/audit.ts";
import { historyAssets } from "../commands/ledger/history-assets.ts";
import { logAssets } from "../commands/ledger/log-assets.ts";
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
 * The ledger's folder, once nothing in it would make Python write, repair or read more: the lock
 * its rotation check takes exists, the active file is not due to rotate, every segment has a
 * canonical name, and the plans folder holds no thread snapshot.
 */
function auditedFolder(env: LedgerEnv, vars: NonNullable<LedgerEnv["env"]>): string {
  const { folder } = historyAssets(env.cwd, env.assetsPath, vars);
  const { assets, rotateAt } = logAssets(env.cwd, env.assetsPath, vars);
  requireDailyDefaults(assets);
  const real = join(realpathSync(folder), "ledger.jsonl");
  const lock = lstatSync(real + LEDGER_LOCK);
  if (!lock.isFile() || (lock.mode & 0o677) !== 0o600 || lock.nlink !== 1 || lock.size === 0)
    deferNow("ledger lock needs Python");
  const size = lstatSync(real, { throwIfNoEntry: false })?.size ?? 0;
  if (rotateAt > 0 && size >= rotateAt) deferNow("ledger needs rotation");
  if (hasOddArchive(real)) deferNow("segment name needs Python");
  const plans = join(folder, "plans");
  if (!isAbsent(plans) && readdirSync(plans).some((name) => name.endsWith(".threads.json")))
    deferNow("thread snapshots need Python");
  return folder;
}

/**
 * `orch.py ledger-check` with `--now` and `--full` only: the clean read-only audit. Repair,
 * migration, repository scoping, a ledger due to rotate, thread snapshots and selection receipts
 * defer. It takes no lock and never writes.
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
    return handled(0, auditLines(auditedFolder(env, env.env), now, flags.has("--full")));
  });
}
