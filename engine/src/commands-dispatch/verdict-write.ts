// `receipts.bind` and the `ok` row of `_dispatch_result`. Under `reviews.lock.sqlite`, only the
// shared read-journal verification and the append run; relevant changes release the lock and
// rebuild outside (at most 3 optimistic attempts + 1 serialized fallback).
import { readFileSync } from "node:fs";

import { AppendFailed } from "../commands/ledger/store.ts";
import { skillVersion } from "../commands/ops/usage-store.ts";
import { reviewWriter, type ReviewWrite } from "../commands/review/review-append.ts";
import { underReviewsLock } from "../commands/review/reviews-lock.ts";
import { saveGovernanceCache, type TailInvalidates } from "./dispatch-ledger.ts";
import type { Accepted } from "./receipt-lookup.ts";
import {
  action,
  type DispatchEnv,
  type DispatchHooks,
  type DispatchResult,
  handled,
} from "./result.ts";
import { boundRow, checkRow, shadowMark, type Plan } from "./verdict-rows.ts";
import { deferOnUnsafeLocks, underRetroLock } from "./verdict-state.ts";

const MAX_ATTEMPTS = 3;
const RETRY_HOLD = "__tail_changed__";

export type ReadyAttempt = {
  plan: Plan;
  accepted: Accepted;
  invalidates: TailInvalidates;
};
export type PreparedAttempt = ReadyAttempt | DispatchResult;
type LoopOutcome = DispatchResult | { status: "done"; current: ReadyAttempt; write: ReviewWrite };

export function adviceOf({ shadow, subject }: Pick<Plan, "shadow" | "subject">): string[] {
  if (shadow === undefined) return [];
  const mark = shadowMark(shadow);
  return [
    `advisory: ${subject.ref} (${mark.reader}) current=${mark.current} shadow=${mark.shadow}`,
  ];
}

const missingTurn = (p: Plan): DispatchResult =>
  handled(1, [
    ...adviceOf(p),
    action("pass the worker turn ID in --observed or with --worker-run"),
  ]);

function makeWriter({ assets, assetsPath }: Accepted, real: string, env: DispatchEnv): ReviewWrite {
  const write = reviewWriter(
    real,
    { map: assets, text: readFileSync(assetsPath, "utf8") },
    { env: env.env ?? {}, skillVersion: skillVersion() },
  );
  write.check();
  return write;
}

const verifyJournal = (cur: ReadyAttempt): boolean =>
  cur.accepted.journal.verify({ invalidates: cur.invalidates });

const appendBound = (w: ReviewWrite, cur: ReadyAttempt): boolean =>
  cur.plan.bound !== undefined ||
  w(
    boundRow(cur.plan),
    () => (verifyJournal(cur) ? undefined : RETRY_HOLD),
    undefined,
    cur.plan.claim,
  ) !== RETRY_HOLD;

const withLocks = (real: string, isImp: boolean, body: () => void): void => {
  deferOnUnsafeLocks(real, isImp);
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
  let [cur, real] = [initial, initial.accepted.view.real];
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      hooks?.onReload?.(attempt, false);
      const next = rebuild(false);
      if ("status" in next) return next;
      [cur, real] = [next, next.accepted.view.real];
    }
    if (cur.plan.run === "") return missingTurn(cur.plan);
    const write = makeWriter(cur.accepted, real, env);
    hooks?.beforeLock?.(attempt);
    if (!verifyJournal(cur)) continue;
    const box = { done: false };
    withLocks(real, cur.plan.role === "implementer", () => {
      hooks?.insideLock?.(attempt);
      if (verifyJournal(cur)) box.done = appendBound(write, cur);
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
    else if (next.accepted.view.real !== real) throw new Error("ledger moved");
    else if (next.plan.run === "") box.out = missingTurn(next.plan);
    else {
      const write = makeWriter(next.accepted, real, env);
      // An already-bound call appends nothing here, so it verifies on its own.
      const current =
        next.plan.bound !== undefined ? verifyJournal(next) : appendBound(write, next);
      if (!current) throw new Error("tail changed");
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
