// `receipts.bind` and the `ok` row of `_dispatch_result`. Under `reviews.lock.sqlite`, only a
// fail-closed tail check (`unaffectedTail`) and the append run; relevant changes release the lock
// and rebuild outside (at most 3 optimistic attempts + 1 serialized fallback).
import { readFileSync, realpathSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter, type ReviewWrite } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import {
  checkDispatchTail,
  saveGovernanceCache,
  type LedgerRevision,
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
import { boundRow, checkRow, type Plan } from "./verdict-rows.ts";
import { underRetroLock } from "./verdict-state.ts";

const MAX_ATTEMPTS = 3;
const RETRY_HOLD = "__tail_changed__";

export type ReadyAttempt = {
  readonly kind: "ready";
  readonly plan: Plan;
  readonly accepted: Accepted;
  readonly invalidates: TailInvalidates;
};
export type PreparedAttempt =
  | ReadyAttempt
  | { readonly kind: "handled"; readonly result: DispatchResult };
type LoopOutcome =
  | { status: "handled"; result: DispatchResult }
  | { status: "done"; current: ReadyAttempt; write: ReviewWrite };

const adviceOf = (plan: Plan): string[] =>
  plan.shadowed ? [`advisory: ${plan.subject.ref} (cap) current=distinct shadow=unresolved`] : [];
const missingTurn = (plan: Plan): DispatchResult =>
  handled(1, [
    ...adviceOf(plan),
    action("pass the worker turn ID in --observed or with --worker-run"),
  ]);

const makeWriter = ({ ledger, assets, assetsPath }: Accepted, env: DispatchEnv): ReviewWrite => {
  const write = reviewWriter(
    ledger,
    { map: assets, text: readFileSync(assetsPath, "utf8") },
    { env: env.env ?? {}, skillVersion: skillVersion() },
  );
  write.check();
  return write;
};

const verifyTail = (real: string, { accepted, invalidates }: ReadyAttempt, env: DispatchEnv) =>
  checkDispatchTail(real, accepted.view.rev, invalidates, {
    before: accepted.side,
    assetsPath: accepted.assetsPath,
    repoRoot: env.repoRoot,
    plansDir: accepted.plansDir,
  });

const appendBound = (
  write: ReviewWrite,
  { plan, invalidates }: ReadyAttempt,
  real: string,
  rev: LedgerRevision,
): boolean =>
  plan.bound !== undefined ||
  write(
    boundRow(plan),
    () => (checkDispatchTail(real, rev, invalidates) !== null ? undefined : RETRY_HOLD),
    undefined,
    plan.claim,
  ) !== RETRY_HOLD;

const withLocks = (real: string, isImp: boolean, body: () => void): void => {
  underReviewsLock(real, undefined, () => {
    if (isImp) underRetroLock(real, () => (body(), true));
    else body();
    return true;
  });
};

function commitLocked(
  initial: ReadyAttempt,
  rebuild: (insideLock: boolean) => PreparedAttempt,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): LoopOutcome {
  let cur = initial;
  let real = cur.accepted.view.real ?? realpathSync.native(cur.accepted.ledger);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      hooks?.onReload?.(attempt, false);
      const next = rebuild(false);
      if (next.kind === "handled") return { status: "handled", result: next.result };
      cur = next;
      real = cur.accepted.view.real ?? realpathSync.native(cur.accepted.ledger);
    }
    if (cur.plan.run === "") return { status: "handled", result: missingTurn(cur.plan) };
    const write = makeWriter(cur.accepted, env);
    hooks?.beforeLock?.(attempt);
    if (verifyTail(real, cur, env) === null) continue;
    const box = { done: false };
    withLocks(real, cur.plan.role === "implementer", () => {
      const rev = verifyTail(real, cur, env);
      if (rev !== null) box.done = appendBound(write, cur, real, rev);
    });
    if (box.done) return { status: "done", current: cur, write };
  }
  const heldRetro = cur.plan.role === "implementer";
  const box: { out?: LoopOutcome } = {};
  withLocks(real, heldRetro, () => {
    hooks?.onReload?.(MAX_ATTEMPTS, true);
    const next = rebuild(true);
    if (next.kind === "handled") box.out = { status: "handled", result: next.result };
    else if (next.plan.role === "implementer" && !heldRetro) throw new Error("retro lock required");
    else if (next.plan.run === "") box.out = { status: "handled", result: missingTurn(next.plan) };
    else {
      const write = makeWriter(next.accepted, env);
      if (!appendBound(write, next, real, next.accepted.view.rev))
        throw new Error("ledger changed under serialized write lock");
      box.out = { status: "done", current: next, write };
    }
  });
  if (box.out === undefined) throw new Error("serialized dispatch-check produced no outcome");
  return box.out;
}

export function record(
  initial: ReadyAttempt,
  rebuild: (insideLock: boolean) => PreparedAttempt,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): DispatchResult {
  let outcome: LoopOutcome;
  try {
    outcome = commitLocked(initial, rebuild, env, hooks);
  } catch (error) {
    if (!(error instanceof AppendFailed)) throw error;
    return handled(1, [action("restore ledger access and rerun dispatch-check")]);
  }
  if (outcome.status === "handled") return outcome.result;
  const { plan, accepted } = outcome.current;
  const advice = adviceOf(plan);
  const { missing } = plan.settings;
  const isOk = missing.length === 0;
  const status = isOk ? "dispatch-check: ok" : `dispatch-check: unverified (${missing.join(", ")})`;
  try {
    outcome.write(checkRow(plan), () => undefined);
  } catch {
    saveGovernanceCache(accepted.view.pending, env.env);
    const retry = action("restore ledger access and rerun the same check");
    return handled(1, [...advice, status, retry]);
  }
  saveGovernanceCache(accepted.view.pending, env.env);
  if (!isOk) {
    const extra = plan.advisory === undefined ? [] : [plan.advisory];
    return handled(0, [
      ...advice,
      status,
      ...extra,
      action("record the unverified settings in the report"),
    ]);
  }
  return handled(0, [...advice, status, action("none; dispatch verified")]);
}
