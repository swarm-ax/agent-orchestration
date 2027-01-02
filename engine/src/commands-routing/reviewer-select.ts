// The tracked `select` of one item: Python's order of holds, refusals, ranking and record. Every
// defer comes before the one write. On a relevant tail or host conflict under the reviews lock,
// it releases the lock and re-reads, at most `ATTEMPTS` times in all, before deferring fail-closed.
import { instanceCaps, mayQueue, queueAction, quotaMask, withinCaps } from "./instance-caps.ts";
import { ledgerLines } from "./ledger-lines.ts";
import { REPORT_CONTRACT } from "./rank.ts";
import {
  lockCapHold,
  lockedInputs,
  recordSelection,
  requireLockedInputs,
  runInputs,
  scoreRow,
} from "./record-selection.ts";
import {
  rankReviewer,
  reviewerItemC6,
  type CrossFamilyC6Context,
  type RankCall,
} from "./reviewer-rank.ts";
import {
  prepareRange,
  type ReviewRange,
  loadHeldHost,
  selectHold,
  type SelectInputs,
} from "./select-early.ts";
import { saveArchiveCache, withArchiveMemo } from "./select-ledger.ts";
import {
  gateDigest,
  prepareQueue,
  requireAnswerableHold,
  trackedQuotaHold,
} from "./select-quota-hold.ts";
import { rankOverride, rankTracked, type SelectOverride } from "./tracked-override.ts";
import {
  action,
  deferNow,
  finish,
  handled,
  isConflict,
  type SelectContext,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

export type ReviewerCall = {
  range?: ReviewRange | undefined;
  /** An explicit reviewer role adds the report contract. */
  explicit: boolean;
  role: string;
  excluded: readonly string[];
  trackedImplementer?: true;
  context: SelectContext;
  plan?: string | undefined;
  available: readonly string[];
  discovery?: readonly string[];
  inputs: SelectInputs;
  implementer: string;
  complexity: string;
  risk: string;
  ref: string;
  repo: string;
  repoDir: string;
  runId: string | undefined;
  rubric: string | undefined;
  paths?: string[];
  surfaceRule?: string;
  override?: SelectOverride | undefined;
  c6?: CrossFamilyC6Context | undefined;
};

/** Optimistic attempts of one `select`; they share one lock-wait budget. */
const ATTEMPTS = 3;

const SCOPE_EVENTS = new Set<unknown>([
  "implementation",
  "review-round",
  "select",
  "complete",
  "self-review",
]);

function observeScopeShadow(
  initialRef: string,
  host: Parameters<typeof selectHold>[1],
  at: Awaited<ReturnType<typeof loadHeldHost>>["at"],
  prepared: ReturnType<typeof prepareRange>,
  held: ReturnType<typeof selectHold>,
): void {
  // Python's orch_cap_update.authors() scans all 5 legacy scope events via
  // orch_scope._scope_receipts(), adding a scope mark to ref_shadow on both rows
  // (for both new reservations and pending_correction's _range_implementer call).
  const reserving = prepared.call.range?.reservation !== undefined;
  if (!reserving && held.hold?.startsWith("worker ") !== true) return;
  if (!at) deferNow("final review correction policy");
  let scopeShadowed = false;
  for (const row of host.rows) {
    if (!SCOPE_EVENTS.has(row["event"]) || row["repo"] === at.repo) continue;
    // Python's _scope_receipts() / shadow_match() ignore row.ref_shadow and row.scope,
    // and at.item.elsewhere(row, false) already classifies row.ref_identity.
    if (at.item.elsewhere(row, false) !== true) continue;
    scopeShadowed = true;
    if (reserving && prepared.call.range !== undefined) prepared.call.range.scopeShadowed = true;
  }
  if (scopeShadowed && held.shadowed !== true)
    held.advisories.push(`advisory: ${initialRef} (scope) current=distinct shadow=unresolved`);
}

function reviewInputs(
  initial: ReviewerCall,
  env: RoutingEnv,
  owner: import("./owner-result.ts").OwnerOutput,
) {
  const { host, at } = loadHeldHost(initial, env, owner);
  const prepared = prepareRange(initial, host, at?.root ?? env.repoRoot, env);
  const counted = {
    ref: prepared.call.ref,
    repo: prepared.call.repo,
    repoDir: prepared.call.repoDir,
    context: prepared.call.context,
    ...(prepared.call.trackedImplementer === true ? { trackedImplementer: true as const } : {}),
    rangeFinal: prepared.call.range?.final,
    rangeHead: prepared.call.range?.head,
    adjudicated: true as const,
  };
  const held = selectHold(counted, host, env, at, prepared.correction);
  observeScopeShadow(initial.ref, host, at, prepared, held);
  held.advisories.unshift(...prepared.lines);
  return { host, at, prepared, held };
}

function capHoldResult(
  held: ReturnType<typeof selectHold>,
  host: Parameters<typeof lockCapHold>[0],
  prepared: ReturnType<typeof prepareRange>,
  env: RoutingEnv,
): RoutingResult {
  // The hold's commands repeat --ledger.
  if (env.ledgerPath !== undefined && !prepared.call.range) deferNow("--ledger hold needs Python");
  if ((prepared.call.range || host.queryOnly === true) && !host.journal.verify())
    deferNow("review inputs changed during select");
  if (!host.journal.directoryUnchanged(host.plansDir)) deferNow("plan changed");
  if (prepared.call.runId !== undefined && prepared.call.runId !== "") lockCapHold(host, env);
  if (host.pendingDefer === undefined) saveArchiveCache(host.pending, env.env);
  return handled(3, [...held.advisories, action(held.hold ?? "")]);
}

function checkRun(
  call: ReviewerCall,
  host: Parameters<typeof lockCapHold>[0],
  env: RoutingEnv,
  advisories: readonly string[],
): void {
  requireLockedInputs(call, host, env, advisories);
  runInputs(
    call,
    host,
    call.range && env.queryFiles?.locked
      ? (reason) => {
          lockCapHold(host, env);
          return finish(handled(1, [...advisories, action(reason)]));
        }
      : undefined,
  );
}

function attemptSelect(
  initial: ReviewerCall,
  env: RoutingEnv,
  attempt: number,
  owner: import("./owner-result.ts").OwnerOutput,
): RoutingResult {
  if (env.lockMeter !== undefined) env.lockMeter.attempts = attempt + 1;
  const { host, at, prepared, held } = reviewInputs(initial, env, owner);
  // The cap is the one hold the port answers, and it exits 3.
  if (held.hold !== undefined) {
    if (initial.override !== undefined) deferNow("override hold needs Python");
    return capHoldResult(held, host, prepared, env);
  }
  const call = prepared.filter();
  checkRun(call, host, env, held.advisories);
  const onEmpty: NonNullable<RankCall["onEmpty"]> = (offers) => {
    const hold = trackedQuotaHold(offers, call, host, env, held);
    if (hold !== undefined) finish(hold);
  };
  const { ref, repo, override, context } = call;
  const role = call.trackedImplementer === true ? "implementer" : "reviewer";
  const caps = instanceCaps(host, { role, ref, repo }, env);
  // Before anything locks: a retry may find the instance full.
  const limited = mayQueue(caps, call.available);
  const record = limited ? prepareQueue(call, host, env, held) : undefined;
  const rank = (available: readonly string[], empty?: () => void) => {
    const discovery = call.discovery ?? call.available;
    const { implementer, complexity, risk } = call;
    // One literal: natively a spread of a spread loses its type.
    const within = { available, discovery, implementer, complexity, risk, capsCounted: true };
    if (override !== undefined) return rankOverride(within, override, host, context.harness);
    // Natively a union of the two function types loses its type.
    const ended: RankCall["onEmpty"] = (offers) => {
      if (empty === undefined) onEmpty(offers);
      else empty();
    };
    const ranked: RankCall = { ...within, onEmpty: ended };
    return call.trackedImplementer
      ? rankTracked(ranked, host, context.harness)
      : rankReviewer({ ...ranked, reserveStages: call.c6 ? [1] : [1, 2, 3] }, host);
  };
  const { pick, all, capped, queue } = withinCaps(
    caps,
    call.available,
    rank,
    ({ rung, candidates, stage }) => ({ rungs: [rung, ...candidates], stage }),
  );
  if (queue !== undefined && record !== undefined) {
    const lines = [...held.advisories, ...surfaceLines(call.surfaceRule), ...ledgerLines(host)];
    const next = action(queueAction(caps, queue, ref, context, env));
    return handled(0, [...lines, ...record(), next]);
  }
  if (pick.stage !== undefined && pick.stage > 1 && call.c6 !== undefined) {
    const c6Hold = reviewerItemC6(call.c6, host, call, env.env);
    // No receipt follows a C6 hold. Even a concurrent plan change must not bypass it via Python.
    if (c6Hold !== undefined) {
      requireAnswerableHold(env);
      return handled(1, [...held.advisories, ...c6Hold]);
    }
  }
  if (host.pendingDefer !== undefined) deferNow(host.pendingDefer);
  const selection = ledgerLines(host);
  const chosen = {
    poolId: pick.poolId,
    rung: pick.rung,
    serviceTier: pick.serviceTier,
    candidates: pick.candidates,
    scoreBreakdown: scoreRow(pick.scoreBreakdown),
    provisional: pick.provisional,
    quotaReasonMask: quotaMask(all.quotaReasonMask, capped),
    action: pick.action,
    followup: pick.followup,
    overrideMetadata: "overrideMetadata" in pick ? pick.overrideMetadata : undefined,
    shadowed: held.shadowed === true,
    aliased: held.aliased === true,
    capMarks: held.capMarks,
  };
  const recorded = recordSelection(call, host, chosen, env, {
    item: at?.item,
    tip: at?.tip,
    observedRuns: held.roundRuns,
    linkedIssues: held.linkedIssues,
    hasCooldown: pick.hasCooldown,
    attempt,
    capped: limited,
    digest: gateDigest(call, host, env),
  });
  if (recorded.failed === true) return handled(1, [...held.advisories, action(recorded.action)]);
  saveArchiveCache(host.pending, env.env);
  const contract = call.explicit && !call.trackedImplementer ? REPORT_CONTRACT : [];
  return handled(0, [
    ...held.advisories,
    ...contract,
    ...surfaceLines(call.surfaceRule),
    ...pick.notes,
    ...selection,
    ...(recorded.gateNotes ?? []),
    action(recorded.action),
  ]);
}

export function selectReviewer(
  call: ReviewerCall,
  env: RoutingEnv,
  owner: import("./owner-result.ts").OwnerOutput,
  refresh: () => { call: ReviewerCall } | { done: RoutingResult },
): RoutingResult {
  return withArchiveMemo(() => {
    let current = call;
    if (env.queryFiles?.recorded !== undefined)
      env.queryFiles.locked = lockedInputs(
        call.range
          ? undefined
          : () => {
              owner.note = "";
              const next = refresh();
              return "done" in next ? next.done : attemptSelect(next.call, env, ATTEMPTS, owner);
            },
      );
    for (let attempt = 0; ; attempt++) {
      try {
        return attemptSelect(current, env, attempt, owner);
      } catch (error) {
        if (!isConflict(error) || attempt + 1 >= ATTEMPTS) throw error;
      }
      env.selectHooks?.onReload?.();
      owner.note = "";
      const next = refresh();
      if ("done" in next) return next.done;
      current = next.call;
    }
  });
}

function surfaceLines(rule?: string): string[] {
  if (rule === undefined || rule === "") return [];
  const surface = ["bounded-work", "harness"].includes(rule) ? "subagent" : "conversation";
  return [`surface: ${surface} (${rule})`];
}
