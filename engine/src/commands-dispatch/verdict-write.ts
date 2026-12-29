// `receipts.bind` and the `ok` row of `_dispatch_result`. Under `reviews.lock.sqlite`, only the
// gate check, read-journal verification and the bind run; relevant changes release the lock and
// rebuild outside (at most 3 optimistic attempts + 1 serialized fallback).

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter, type ReviewWrite } from "../commands/review/review-append.ts";
import type { StorageAssets } from "../commands/review/review-storage.ts";
import {
  dispatchAssetsBytes,
  saveGovernanceCache,
  type TailInvalidates,
} from "./dispatch-ledger.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  action,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  handled,
} from "./result.ts";
import { commitDispatchGate } from "./verdict-gate.ts";
import {
  withDispatchLocks,
  requireFastLock,
  tailChanged,
  sameTarget,
  trackConflict,
  type WriteEnv,
  metered,
  reviewsLockBudget,
  ReviewsLockTimeoutError,
  underWriteLock,
} from "./verdict-lock.ts";
import { boundRow, checkRow, shadowMark, type Plan } from "./verdict-rows.ts";

export { checkHeldGateWrite, prepareDispatchGate } from "./verdict-gate.ts";

const MAX_ATTEMPTS = 3;
const RETRY_HOLD = "__tail_changed__";

export type ReadyAttempt = {
  plan: Plan;
  accepted: Pick<Accepted, "assets" | "assetsPath" | "view" | "journal">;
  invalidates: TailInvalidates;
};
export type PreparedAttempt = ReadyAttempt | DispatchResult;
type Committed = {
  checkFailed?: boolean;
  status: "done";
  current: ReadyAttempt;
  write: ReviewWrite;
  notes: string[];
};
type LoopOutcome = DispatchResult | Committed;
type DispatchWriter = { write: ReviewWrite; storage: StorageAssets };

function adviceLabel({ ref, identity }: Plan["subject"]): string {
  if (!ref.includes("://")) return ref;
  const { authority, repo_path: path, item_id: item } = identity;
  if (typeof authority !== "string" || typeof path !== "string" || typeof item !== "string")
    return "unverified";
  return `${authority}/${path}#${item}`;
}

export function adviceOf({ shadow, subject }: Pick<Plan, "shadow" | "subject">): string[] {
  if (shadow === undefined) return [];
  const mark = shadowMark(shadow);
  return [
    `advisory: ${adviceLabel(subject)} (${mark.reader}) current=${mark.current} shadow=${mark.shadow}`,
  ];
}

const missingTurn = (p: Plan): DispatchResult =>
  handled(1, [
    ...adviceOf(p),
    action("pass the worker turn ID in --observed or with --worker-run"),
  ]);

function makeWriter(
  { assets, assetsPath, journal }: ReadyAttempt["accepted"],
  real: string,
  env: DispatchEnv,
  writes = true,
): DispatchWriter {
  const storage = {
    map: assets,
    text: dispatchAssetsBytes(journal, assetsPath)?.toString("utf8") ?? "",
  };
  const write = reviewWriter(real, storage, { env: env.env ?? {}, skillVersion: skillVersion() });
  if (writes) write.check();
  return { write, storage };
}

const verifyJournal = (cur: ReadyAttempt): boolean =>
  cur.accepted.journal.verify({ invalidates: cur.invalidates });

const appendBound = (w: ReviewWrite, cur: ReadyAttempt): boolean =>
  cur.plan.bound !== undefined
    ? // A replayed correction claim is the one Python answers without reaching `bind`.
      cur.plan.replayed === true
      ? verifyJournal(cur)
      : underWriteLock(cur.accepted.view.real, () => verifyJournal(cur))
    : w(
        cur.plan.receipt === null ? (cur.plan.claim ?? tailChanged()) : boundRow(cur.plan),
        () => (verifyJournal(cur) ? undefined : RETRY_HOLD),
        undefined,
        cur.plan.receipt === null ? undefined : cur.plan.claim,
      ) !== RETRY_HOLD;

function bind(
  cur: ReadyAttempt,
  { write, storage }: DispatchWriter,
  env: WriteEnv,
  hooks: DispatchHooks | undefined,
  beforeVerify?: () => void,
): LoopOutcome | undefined {
  const { stop } = cur.plan;
  if (stop !== undefined) {
    beforeVerify?.();
    return verifyJournal(cur) ? handled(stop.exitCode, [action(stop.text)]) : undefined;
  }
  const notes = commitDispatchGate(
    cur,
    storage,
    env,
    () => {
      beforeVerify?.();
      return cur.plan.settings.hold === undefined ? appendBound(write, cur) : verifyJournal(cur);
    },
    hooks?.beforeGateLock,
  );
  return notes === undefined ? undefined : { status: "done", current: cur, write, notes };
}

function needsRetroLock(plan: Plan): boolean {
  return plan.role === "implementer" && plan.settings.hold === undefined;
}

// Attempt four rebuilds unlocked and verifies the cached plan only below 5 s of total wait.
function serialized(
  initial: ReadyAttempt,
  rebuild: () => PreparedAttempt,
  env: WriteEnv,
  hooks?: DispatchHooks,
): LoopOutcome {
  const real = initial.accepted.view.real;
  requireFastLock(env.lockBudget);
  if (env.lockMeter !== undefined) env.lockMeter.attempts = MAX_ATTEMPTS + 1;
  const next = rebuild();
  if ("status" in next) return next;
  if (!sameTarget(initial, next)) tailChanged();
  if (next.plan.run === "" && next.plan.receipt !== null && next.plan.settings.hold === undefined)
    return missingTurn(next.plan);
  const write = makeWriter(next.accepted, real, env);
  const box: { out?: LoopOutcome | undefined } = {};
  withDispatchLocks(real, needsRetroLock(next.plan), env.lockBudget, () => {
    requireFastLock(env.lockBudget);
    box.out = bind(next, write, env, hooks, () => {
      requireFastLock(env.lockBudget);
      hooks?.onReload?.(MAX_ATTEMPTS, true);
    });
  });
  if (box.out === undefined) tailChanged();
  return box.out;
}

function directCheck(
  cur: ReadyAttempt,
  { write, storage }: DispatchWriter,
  env: WriteEnv,
  hooks?: DispatchHooks,
): Committed | undefined {
  let checkFailed = false;
  const append = () => {
    if (
      cur.plan.settings.off === true ||
      cur.plan.settings.hold !== undefined ||
      cur.plan.resolution !== undefined
    )
      return verifyJournal(cur);
    try {
      return (
        write(checkRow(cur.plan), () => (verifyJournal(cur) ? undefined : RETRY_HOLD)) !==
        RETRY_HOLD
      );
    } catch (error) {
      if (!(error instanceof AppendFailed)) throw error;
      checkFailed = true;
      return true;
    }
  };
  const notes = commitDispatchGate(cur, storage, env, append, hooks?.beforeGateLock);
  return notes === undefined
    ? undefined
    : { status: "done", current: cur, write, notes, checkFailed };
}

const needsWrite = (plan: Plan): boolean =>
  plan.stop === undefined &&
  (plan.settings.off !== true || plan.receipt !== null || plan.claim !== undefined);

function commitLocked(
  initial: ReadyAttempt,
  rebuild: () => PreparedAttempt,
  env: WriteEnv,
  hooks?: DispatchHooks,
): LoopOutcome {
  let conflicts = 0;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (env.lockMeter !== undefined) env.lockMeter.attempts = attempt + 1;
    if (attempt > 0) hooks?.onReload?.(attempt, false);
    const cur = attempt === 0 ? initial : rebuild();
    if ("status" in cur) return cur;
    if (cur.plan.run === "" && cur.plan.receipt !== null && cur.plan.settings.hold === undefined)
      return missingTurn(cur.plan);
    const real = cur.accepted.view.real;
    // An `off` check without a receipt or claim writes no ledger row, so an unwritable ledger passes.
    const write = makeWriter(cur.accepted, real, env, needsWrite(cur.plan));
    hooks?.beforeLock?.(attempt);
    if (!verifyJournal(cur)) continue;
    const box: { out?: LoopOutcome | undefined } = {};
    if (cur.plan.receipt === null && cur.plan.slot === undefined) {
      const committed = directCheck(cur, write, env, hooks);
      if (committed !== undefined) return committed;
      continue;
    }
    withDispatchLocks(real, needsRetroLock(cur.plan), env.lockBudget, () => {
      hooks?.insideLock?.(attempt);
      const tracked = trackConflict(initial, cur, () => conflicts++);
      box.out = bind(tracked, write, env, hooks);
    });
    if (box.out !== undefined) return box.out;
  }
  if (conflicts !== MAX_ATTEMPTS) tailChanged();
  return serialized(initial, rebuild, env, hooks);
}

function finishHold(
  { current, write, notes }: Committed,
  hold: NonNullable<Plan["settings"]["hold"]>,
): DispatchResult {
  let decision = hold.decision;
  try {
    write(checkRow(current.plan), () => undefined);
  } catch {
    decision += "; restore ledger access and rerun the same check";
  }
  return handled(3, [
    `dispatch-check: mismatch (${hold.mismatches.join(", ")})`,
    ...notes,
    action(decision),
  ]);
}

function recordsCheckAfterGate(plan: Plan): boolean {
  return (
    plan.settings.off !== true &&
    plan.replayed !== true &&
    (plan.receipt !== null || plan.slot !== undefined || plan.resolution !== undefined)
  );
}

export function record(
  initial: ReadyAttempt,
  rebuild: () => PreparedAttempt,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  let outcome: LoopOutcome;
  try {
    const lockBudget = env.lockBudget ?? reviewsLockBudget(env.env ?? {});
    outcome = metered(lockBudget, env.lockMeter, () =>
      commitLocked(initial, rebuild, { ...env, lockBudget }, hooks),
    );
  } catch (error) {
    if (error instanceof ReviewsLockTimeoutError)
      return handled(1, [
        action(`${error.message}; check active orch processes and rerun dispatch-check`),
      ]);
    if (!(error instanceof AppendFailed)) throw error;
    return handled(1, [action("restore ledger access and rerun dispatch-check")]);
  }
  if (outcome.status !== "done") return outcome;
  const { plan, accepted } = outcome.current;
  const advice = adviceOf(plan);
  const { missing, hold } = plan.settings;
  if (hold !== undefined) return finishHold(outcome, hold);
  const off = plan.settings.off === true;
  const verdict =
    missing.length === 0
      ? "dispatch-check: ok"
      : `dispatch-check: unverified (${missing.join(", ")})`;
  const status = off ? "dispatch-check: off" : verdict;
  let checkFailed = outcome.checkFailed === true;
  try {
    if (recordsCheckAfterGate(plan)) outcome.write(checkRow(plan), () => undefined);
  } catch {
    checkFailed = true;
  }
  saveGovernanceCache(accepted.view.pending, env.env);
  if (checkFailed)
    return handled(1, [
      ...advice,
      status,
      ...outcome.notes,
      action("restore ledger access and rerun the same check"),
    ]);
  const recorded =
    plan.adopted === undefined
      ? []
      : [
          `recorded turn: ${plan.adopted}; pass this exact spelling to later --run-id and --complete-event flags`,
        ];
  if (missing.length > 0) {
    const extra = plan.advisory === undefined ? [] : [plan.advisory];
    return handled(0, [
      ...advice,
      status,
      ...extra,
      ...recorded,
      action("record the unverified settings in the report"),
    ]);
  }
  return handled(0, [
    ...advice,
    status,
    ...outcome.notes,
    ...recorded,
    action(off ? "none; dispatch verification is off" : "none; dispatch verified"),
  ]);
}
