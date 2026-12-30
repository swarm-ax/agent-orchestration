import { existsSync } from "node:fs";

import type { PyObject } from "../commands/landing/forge/py-json.ts";
import { gatesLockPath, pySplit, reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { repoAliases, repoKey } from "../commands/landing/identity.ts";
import { createInvalidates, type TailInvalidates } from "../commands/review/entry-e1.ts";
import { type ReviewsLockBudget, underReviewsLock } from "../commands/review/reviews-lock.ts";
import { deferOnUnsafeLock, SIDECARS } from "../commands/shared/lock-db.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow } from "./result.ts";

const RETRO_EVENTS: readonly string[] = ["dispatch", "dispatch-exempt", "dispatch-hold"];

function retroLockPath(real: string): string {
  const lock = `${real}.retro.lock.sqlite`;
  if (Buffer.byteLength(lock) > 504 || Buffer.byteLength(pySplit(lock)[1]) > 255 - 8)
    deferNow("retro lock path too long");
  return lock;
}

/** Check lock files before any lock file is created. */
function deferOnUnsafeLocks(real: string, isImp: boolean): void {
  deferOnUnsafeLock(reviewsLockPath(real));
  if (isImp) deferOnUnsafeLock(retroLockPath(real));
  const index = `${real}.gates.json`;
  // Unverified settings never take the gate lock; an unsafe database is refused when it is taken.
  if (existsSync(index)) deferOnUnsafeLock(gatesLockPath(index), SIDECARS);
}

export function checkRetroEntries(
  entries: readonly { row: Readonly<Record<string, unknown>> }[],
  realLedger: string,
  repo: string,
  ref: string,
  assets: YamlMap,
): void {
  retroLockPath(realLedger);
  const key = repoKey(repo);
  const retroRepo = repoAliases(assets).get(key) ?? key;
  const target = cleanRef(ref);
  for (const { row } of entries) {
    if (
      typeof row.event === "string" &&
      RETRO_EVENTS.includes(row.event) &&
      row.repo === retroRepo &&
      row.ref === target &&
      (Boolean(row.reservation_state) || row.event === "dispatch-hold")
    )
      deferNow("retro dispatch reservation needs Python");
  }
}

export function buildDispatchInvalidates(
  assets: YamlMap,
  row: Readonly<Record<string, unknown>>,
  repo: string,
  ref: string,
  runsIn: readonly unknown[],
  rounds: readonly PyObject[],
): TailInvalidates {
  const runs = new Set<string>();
  for (const v of runsIn) if (typeof v === "string" && v !== "") runs.add(v);
  for (const r of rounds) {
    const id = r.get("run_id");
    if (typeof id === "string" && id !== "") runs.add(id);
  }
  const linked = Array.isArray(row.linked_issues)
    ? row.linked_issues.filter((x): x is string => typeof x === "string")
    : [];
  return createInvalidates({
    targetRepos: [repo],
    aliases: repoAliases(assets),
    targetRefs: [ref],
    ...(linked.length > 0 ? { linkedIssues: linked } : {}),
    targetRunIds: [...runs],
    repoTransfers: preference(assets, "review.repo_transfers"),
    legacyItemRefs: preference(assets, "review.legacy_item_refs"),
  });
}

export function withDispatchLocks(
  real: string,
  isImp: boolean,
  budget: ReviewsLockBudget,
  body: () => void,
): void {
  deferOnUnsafeLocks(real, isImp);
  underReviewsLock(real, budget, () => {
    if (isImp) budget.lock(retroLockPath(real), body);
    else body();
    return true;
  });
}
