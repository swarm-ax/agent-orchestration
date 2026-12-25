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
  type GitQuery,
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
  plan: Plan;
  accepted: Accepted;
  invalidates: TailInvalidates;
  gitQueries: readonly GitQuery[];
};
export type PreparedAttempt = ReadyAttempt | DispatchResult;
type LoopOutcome = DispatchResult | { status: "done"; current: ReadyAttempt; write: ReviewWrite };

const adviceOf = (p: Plan) =>
  p.shadowed ? [`advisory: ${p.subject.ref} (cap) current=distinct shadow=unresolved`] : [];
const missingTurn = (p: Plan) =>
  handled(1, [
    ...adviceOf(p),
    action("pass the worker turn ID in --observed or with --worker-run"),
  ]);
const realOf = (a: Accepted) => a.view.real ?? realpathSync.native(a.ledger);

function makeWriter({ ledger, assets, assetsPath }: Accepted, env: DispatchEnv): ReviewWrite {
  const write = reviewWriter(
    ledger,
    { map: assets, text: readFileSync(assetsPath, "utf8") },
    { env: env.env ?? {}, skillVersion: skillVersion() },
  );
  write.check();
  return write;
}

const verifyTail = (
  real: string,
  { accepted, invalidates, gitQueries }: ReadyAttempt,
  env: DispatchEnv,
) =>
  checkDispatchTail(real, accepted.view.rev, invalidates, {
    before: accepted.side,
    assetsPath: accepted.assetsPath,
    repoRoot: env.repoRoot,
    plansDir: accepted.plansDir,
    gitQueries,
  });

const appendBound = (w: ReviewWrite, cur: ReadyAttempt, real: string, rev: LedgerRevision) =>
  cur.plan.bound !== undefined ||
  w(
    boundRow(cur.plan),
    () => (checkDispatchTail(real, rev, cur.invalidates) !== null ? undefined : RETRY_HOLD),
    undefined,
    cur.plan.claim,
  ) !== RETRY_HOLD;

const withLocks = (real: string, isImp: boolean, body: () => void) =>
  underReviewsLock(real, undefined, () => {
    if (isImp) underRetroLock(real, () => (body(), true));
    else body();
    return true;
  });

function commitLocked(
  initial: ReadyAttempt,
  rebuild: (insideLock: boolean) => PreparedAttempt,
  env: DispatchEnv,
  hooks?: DispatchHooks,
): LoopOutcome {
  let [cur, real] = [initial, realOf(initial.accepted)];
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      hooks?.onReload?.(attempt, false);
      const next = rebuild(false);
      if ("status" in next) return next;
      [cur, real] = [next, realOf(next.accepted)];
    }
    if (cur.plan.run === "") return missingTurn(cur.plan);
    const write = makeWriter(cur.accepted, env);
    hooks?.beforeLock?.(attempt);
    if (verifyTail(real, cur, env) === null) continue;
    const box = { done: false };
    withLocks(real, cur.plan.role === "implementer", () => {
      hooks?.insideLock?.(attempt);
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
    if ("status" in next) box.out = next;
    else if (next.plan.role === "implementer" && !heldRetro) throw new Error("retro lock");
    else if (next.plan.run === "") box.out = missingTurn(next.plan);
    else {
      const write = makeWriter(next.accepted, env);
      if (!appendBound(write, next, real, next.accepted.view.rev)) throw new Error("tail changed");
      box.out = { status: "done", current: next, write };
    }
  });
  if (box.out === undefined) throw new Error("no outcome");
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
  if (outcome.status !== "done") return outcome;
  const { plan, accepted } = outcome.current;
  const advice = adviceOf(plan);
  const { missing } = plan.settings;
  const status =
    missing.length === 0
      ? "dispatch-check: ok"
      : `dispatch-check: unverified (${missing.join(", ")})`;
  let checkFailed = false;
  try {
    outcome.write(checkRow(plan), () => undefined);
  } catch {
    checkFailed = true;
  }
  saveGovernanceCache(accepted.view.pending, env.env);
  if (checkFailed)
    return handled(1, [
      ...advice,
      status,
      action("restore ledger access and rerun the same check"),
    ]);
  if (missing.length > 0) {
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
