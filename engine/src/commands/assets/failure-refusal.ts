import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { lockFilePath, pySplit } from "../landing/forge/state-files.ts";
import { holdLockDb, tryLockDb } from "../shared/lock-db.ts";
import {
  deferNow,
  deferralReason,
  guarded,
  handled,
  type CommandResult,
} from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import { appendRow, preflightAppend, scanRefusals } from "./failure-ledger.ts";

export const REFUSAL_COMMAND_CHARS = 200;
type LockHandle = ReturnType<typeof holdLockDb>;
type LockWait = NonNullable<Parameters<typeof holdLockDb>[1]>;
const REFUSALS_LOCK_WAIT: LockWait = { timeout: 15_000, min: 1_000, max: 10_000 };
const RESERVE_RETRY =
  "rerun orch.py select and log its new selection with orch.py log --event select before dispatch";
const PROVIDER_ID_RE = pythonRegex(String.raw`^[A-Za-z0-9._:/-]+\Z`);

export type RefusalsLockOptions = {
  readonly wait?: LockWait;
  readonly argv?: readonly string[];
  readonly hold?: typeof holdLockDb;
  readonly tryHold?: typeof tryLockDb;
};

const CTRL_RE = pythonRegex(String.raw`[\x00-\x1f\x7f]`);
const CTRL_ESC_RE = pythonRegex(String.raw`[\x00-\x1f\x7f\\']`, "g");
const escCtrl = (c: string) =>
  c === "'" ? "\\'" : JSON.stringify(c).slice(1, -1).replace("\\u00", "\\x");
const quoteOne = (v: string): string =>
  CTRL_RE.test(v) ? `$'${v.replace(CTRL_ESC_RE, escCtrl)}'` : shellQuote(v);

export class RefusalsContentionError extends Error {
  readonly reason = "lock-timeout";
  readonly targetPath: string;
  readonly actionLine: string;
  constructor(targetPath: string, argv: readonly string[]) {
    const cmd = argv.length > 0 ? argv.map(quoteOne).join(" ") : "orch.py";
    const actionLine = `action: another orch call is changing ${targetPath.replaceAll("\r", " ").replaceAll("\n", " ")}; rerun ${cmd} when it finishes`;
    super(actionLine);
    this.name = "RefusalsContentionError";
    this.targetPath = targetPath;
    this.actionLine = actionLine;
  }
}

export class RefusalsTargetError extends Error {
  override name = "RefusalsTargetError";
}

export const refusalsLockPath = (realPath: string): string => {
  const lock = `${realPath}.refusals.lock.sqlite`;
  const [dir, name] = pySplit(lock);
  return Buffer.byteLength(lock) <= 504 && Buffer.byteLength(name) <= 247
    ? lock
    : lockFilePath(
        dir,
        `refusals.${createHash("sha256").update(realPath, "utf8").digest("hex")}.lock.sqlite`,
      );
};

export function withRefusalsLock<T>(
  realPath: string,
  enabled: boolean,
  work: () => T,
  opts?: RefusalsLockOptions,
): T {
  if (!enabled) return work();
  mkdirSync(dirname(realPath), { recursive: true });
  const lockPath = refusalsLockPath(realPath);
  let handle: LockHandle;
  try {
    handle = (opts?.hold ?? holdLockDb)(lockPath, opts?.wait ?? REFUSALS_LOCK_WAIT);
  } catch {
    let last: LockHandle | undefined;
    try {
      last = (opts?.tryHold ?? tryLockDb)(lockPath);
    } catch (error) {
      throw new RefusalsTargetError(
        `Refusals lock is unusable (${lockPath}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (last === undefined) throw new RefusalsContentionError(realPath, opts?.argv ?? []);
    handle = last;
  }
  try {
    return work();
  } finally {
    try {
      handle.release();
    } catch {
      /* closing drops the lock */
    }
  }
}

export const refusalStep = (
  final: boolean,
  attempts: number,
  limit: number,
  count: number,
  maxFamilies: number,
  unreadable: boolean,
): "stop" | "switch" | "retry" =>
  final || (unreadable && count >= maxFamilies)
    ? "stop"
    : attempts >= limit || unreadable
      ? "switch"
      : "retry";

export type RefusalFailureInput = {
  readonly ledgerReal: string;
  readonly ledgerLimit: number;
  readonly env: Parameters<typeof appendRow>[2];
  readonly argv: readonly string[];
  readonly nowIso: string;
  readonly repo: string;
  readonly ref: string;
  readonly role: string;
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly runId: string | undefined;
  readonly family: string | undefined;
  readonly evidence: { readonly error_excerpt: string; readonly error_hash: string };
  readonly writeFriction: boolean;
  readonly capped: boolean;
  readonly retries: number;
  readonly reword: boolean;
  readonly maxFamilies: number;
  readonly longRunning: boolean;
  readonly full: boolean;
  readonly unreadable: boolean;
  readonly assetsPath: string;
  readonly hasSelect?: boolean;
  readonly readOriginalSelect?: () => string[] | string;
  readonly lockOpts?: RefusalsLockOptions;
};

const refusalAction = (
  i: RefusalFailureInput,
  step: "stop" | "switch" | "retry",
  refused: ReadonlySet<string>,
  count: number,
  original: readonly string[] | undefined,
): string => {
  if (step === "stop")
    return `action: stop this task and report the refusals from ${count} families to the owner with each provider and excerpt; do not switch providers again`;
  if (step === "retry")
    return `action: retry on the same provider instance ${i.longRunning ? "in a fresh child with a short brief, not in the blocked thread" : "in the same thread"}: ${i.reword ? "reword the brief to state the task's real, legitimate purpose plainly, describing the same work accurately without hiding or changing it" : "repeat the same brief"}; use the new attempt's --run-id if it refuses${i.capped ? `; ${RESERVE_RETRY}` : ""}`;
  const names = [...refused].sort();
  const excludes = names.map((p) => ` --exclude-provider ${shellQuote(p)}`).join("");
  const command =
    original === undefined
      ? `rerun the original orch.py select for this item with the same inputs plus --role ${i.role}`
      : "run orch.py " + ["select", ...original, "--role", i.role].map(shellQuote).join(" ");
  let rerun = command + excludes;
  if (!i.full && Array.from(rerun).length > REFUSAL_COMMAND_CHARS)
    rerun = `rerun this failure call with the same --run-id and --full to print the select command excluding ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` \u2026 ${names.length - 3} more (rerun with --full)` : ""}`;
  return `action: ${rerun}${i.capped ? " and log its new selection with orch.py log --event select" : ""}, then follow its action line to dispatch the candidate${i.longRunning ? " in a fresh child with a short brief" : ""} with the same accurate brief; use the new attempt's --provider and --run-id if it refuses`;
};

const formatRefusalLines = (
  i: RefusalFailureInput,
  step: "stop" | "switch" | "retry",
  attempts: number,
  refused: ReadonlySet<string>,
  count: number,
  unattributed: number,
  original: readonly string[] | undefined,
): string[] => [
  ...(i.unreadable && i.provider !== undefined
    ? [
        `note: provider ${shellQuote(i.provider)} has unreadable configuration; run orch.py check --assets ${shellQuote(i.assetsPath)}`,
      ]
    : []),
  `log: --event complete --outcome failed --failure-class refusal --ref ${shellQuote(i.ref)} --role ${shellQuote(i.role)} --repo ${shellQuote(i.repo)}`,
  ...(i.full
    ? [
        `class: refusal; earlier refusals on this instance: ${attempts}/${i.retries}; families refused: ${count}/${i.maxFamilies}${unattributed > 0 ? `; unattributed refusals: ${unattributed}` : ""}`,
      ]
    : []),
  refusalAction(i, step, refused, count, original),
];

function refusalRow(
  i: RefusalFailureInput,
  step: string,
  hasFam: boolean,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    event: "friction",
    ts: i.nowIso,
    repo: i.repo,
    ref: i.ref,
    category: "refusal",
    severity: "P2",
    role: i.role,
    provider: i.provider ?? null,
    provider_given: i.provider !== undefined,
    run_id: i.runId ?? null,
    component: "skill:agent-orchestration",
    note: `provider refused the task; next: ${step}`,
    failure_class: "refusal",
    ...i.evidence,
  };
  if (i.model !== undefined && i.model !== "") base.model = i.model;
  if (hasFam) base.family = i.family;
  return base;
}

/** The answer of a writer that already holds a lock, so it no longer defers. */
export const ledgerChangedAction = (real: string, argv: readonly string[]): string =>
  `action: ledger changed during write; check ${real} and rerun ${argv.map(quoteOne).join(" ")}`;

export function handleRefusalFailure(i: RefusalFailureInput): CommandResult {
  return guarded(() => {
    const { provider, runId } = i;
    if (
      (provider !== undefined && !PROVIDER_ID_RE.test(provider)) ||
      (runId !== undefined && runId !== "" && runKey(runId) === undefined)
    )
      return handled(1, [
        "action: rerun failure with the target --repo, provider instance, and valid --run-id",
      ]);
    if (i.hasSelect === true && i.readOriginalSelect === undefined)
      deferNow("--select needs Python");
    const original = i.readOriginalSelect?.();
    if (typeof original === "string")
      return handled(1, [
        `error: ${original}`,
        "action: rerun failure with --select set to the arguments of the original select call",
      ]);
    const pre = scanRefusals(i.ledgerReal, i.repo, i.ref, i.role, runId);
    if (pre.replay === undefined && i.writeFriction) preflightAppend(i.ledgerReal, i.env);
    try {
      return withRefusalsLock(
        i.ledgerReal,
        i.writeFriction,
        () => {
          const scan = scanRefusals(i.ledgerReal, i.repo, i.ref, i.role, runId);
          if (scan.replay?.recorded !== undefined && provider !== scan.replay.recorded)
            return handled(1, [
              `error: run ${runId ?? ""} already recorded for ${scan.replay.recorded}`,
              "action: rerun failure with a new --run-id",
            ]);
          const hasFam = i.family !== undefined && i.family !== "";
          const st = scan.replay ?? {
            attempts: scan.attemptsBy.get(provider) ?? 0,
            refused: new Set([...scan.refused, ...(provider === undefined ? [] : [provider])]),
            families: new Set([...scan.families, ...(hasFam ? [i.family] : [])]),
            unattributed: scan.unattributed + (hasFam ? 0 : 1),
          };
          const count = st.families.size;
          const step = refusalStep(
            count >= i.maxFamilies && (count > 1 || st.attempts >= i.retries),
            st.attempts,
            i.retries,
            count,
            i.maxFamilies,
            i.unreadable,
          );
          if (scan.replay === undefined && i.writeFriction)
            appendRow(i.ledgerReal, refusalRow(i, step, hasFam), i.env, i.ledgerLimit, false);
          return handled(
            0,
            formatRefusalLines(i, step, st.attempts, st.refused, count, st.unattributed, original),
          );
        },
        { ...i.lockOpts, argv: i.lockOpts?.argv ?? i.argv },
      );
    } catch (error) {
      if (error instanceof RefusalsContentionError) return handled(1, [error.actionLine]);
      if (error instanceof RefusalsTargetError)
        return handled(1, [
          "action: restore ledger access and rerun failure to determine whether a retry remains",
        ]);
      // The ledger folder and the lock may exist by now, so this run no longer defers.
      if (deferralReason(error) !== undefined)
        return handled(1, [ledgerChangedAction(i.ledgerReal, i.argv)]);
      throw error;
    }
  });
}
