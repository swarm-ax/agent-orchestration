// `ledger-check` without `--repair` or `--migrate`: the read-only audit of a single ledger and its
// archives (`ledger_check_cmd` in orch_ledger_reports.py).
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  auditLines,
  auditTime,
  type AuditOptions,
  PLAIN_REPO,
  receiptTtlHours,
  requireDailyDefaults,
} from "../commands/ledger/audit.ts";
import { historyAssets, namedLedger } from "../commands/ledger/history-assets.ts";
import {
  databaseGuard,
  ensureLockBeforeRotate,
  requireFreeLock,
  requirePlainLock,
} from "../commands/ledger/lock-probe.ts";
import { hasOddArchive, LEDGER_LOCK } from "../commands/ledger/store.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { parseFlags, text, type Spec } from "./argv.ts";
import {
  answerLedger,
  defer as deferFeature,
  rejectInput,
  handled,
  type LedgerCommandResult,
  type LedgerEnv,
} from "./report-refusal.ts";
import { requireEmptySandbox } from "./sandbox.ts";

const LEDGER_CHECK: Spec = {
  command: "ledger-check",
  valued: { "--now": null, "--repo": null, "--ledger": null },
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
  plansDir: string,
): { folder: string; real: string; rotateAt: number; needsLock: boolean; options: AuditOptions } {
  if (!lockAbsent) requirePlainLock(lock);
  const folder = dirname(lock);
  const guard = databaseGuard(folder);
  const history = historyAssets(env.cwd, env.assetsPath, vars, guard, true, false, false);
  const { assets, rotateAt } = history;
  requireDailyDefaults(assets);
  const ttlHours = receiptTtlHours(assets, history.text);
  let repo: string | undefined;
  if (repoArg !== "") {
    if (!PLAIN_REPO.test(repoArg) || history.hasLedgerPolicy === true)
      deferFeature("repository scope needs Python");
    repo = history.repoKey(repoArg);
  }
  const real = join(realpathSync(folder), basename(lock).slice(0, -LEDGER_LOCK.length));
  if (hasOddArchive(real)) deferFeature("segment name needs Python");
  const needsLock = rotateAt > 0 && !isAbsent(real);
  if (needsLock) {
    if (!lockAbsent) {
      if (process.argv[0] !== process.execPath) deferFeature("no Node to inspect the ledger lock");
      requireFreeLock(real + LEDGER_LOCK);
    }
    // As in Python, the size counts once the lock was free: a writer may have grown the file.
    if ((lstatSync(real, { throwIfNoEntry: false })?.size ?? 0) >= rotateAt)
      deferFeature("ledger needs rotation");
  }
  return {
    folder,
    real,
    rotateAt,
    needsLock,
    options: {
      repoKey: (name) => history.repoKey(name),
      ttlHours,
      plansDir,
      ...(repo === undefined ? {} : { repo }),
    },
  };
}

export function runLedgerCheck(argv: readonly string[], env: LedgerEnv): LedgerCommandResult {
  return answerLedger("ledger-check", argv, () => {
    if (
      argv.some(
        (arg) =>
          arg === "--repair" ||
          arg === "--migrate" ||
          arg === "--repo-dir" ||
          arg.startsWith("--repo-dir="),
      )
    )
      deferFeature("ledger repair, migration, or checkout audit policy");
    const flags = parseFlags(LEDGER_CHECK, argv);
    const now = auditTime(text(flags, "--now"));
    const repoArg = text(flags, "--repo");
    const folder = dirname(resolve(env.cwd, env.assetsPath));
    const ledger = namedLedger(text(flags, "--ledger"), env.cwd) ?? join(folder, "ledger.jsonl");
    const lock = ledger + LEDGER_LOCK;
    const lockAbsent = isAbsent(lock);
    if (env.env === undefined && text(flags, "--ledger") !== "")
      rejectInput("ledger path needs an environment");
    if (repoArg !== "" && (env.env === undefined || !PLAIN_REPO.test(repoArg)))
      deferFeature("repository scope needs Python");
    if (
      env.env === undefined ||
      (ledger === join(folder, "ledger.jsonl") &&
        lockAbsent &&
        isAbsent(ledger) &&
        isAbsent(resolve(env.cwd, env.assetsPath)))
    ) {
      if (repoArg !== "") deferFeature("repository scope needs Python");
      requireEmptySandbox(env);
      return handled(0, ["ok: no ledger gaps found"]);
    }
    // Days are counted in this process's zone, so the caller's `TZ` must match it.
    if (env.env.TZ !== process.env.TZ) deferFeature("TZ differs from process TZ");
    const { real, rotateAt, needsLock, options } = auditedFolder(
      env,
      env.env,
      lock,
      lockAbsent,
      repoArg,
      join(folder, "plans"),
    );
    const lines = auditLines(real, now, flags.has("--full"), options);
    if (needsLock && lockAbsent) ensureLockBeforeRotate(real, real + LEDGER_LOCK, rotateAt);
    return handled(0, lines);
  });
}
