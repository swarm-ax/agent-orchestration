// F14.7-F14.11, `orch_landing_base.execute_queue_or_merge`: under the target's landing lock, the
// live range read and checked again, the ledger rechecked, the effect guard, then the queued
// receipt's confirmation, the queue or the merge. The identity observer is a no-op: Python retires
// that layer.
import { Defer } from "../../review/report-text.ts";
import type { LandArgs, LandingStop } from "../entry.ts";
import { LandingRetry, PyKeyError, QueueOutcomeUnknown, unread } from "./errors.ts";
import { liveRange, statusAttestation } from "./finish-live.ts";
import type {
  FinishCommands,
  FinishPlan,
  FinishPorts,
  LandingPreflight,
  PyJson,
  PyObject,
} from "./finish-ports.ts";
import { heldOutput } from "./forge-text.ts";
import { defaultLedger, targetLockPath } from "./markers.ts";
import { lineageNote } from "./merged-lineage.ts";
import { at } from "./py-value.ts";
import { adviceAfterMerge, closeLineage } from "./receipt-closing.ts";

/** `LedgerRecheckHold`: the ledger recheck held just before the queue mutation. */
class RecheckHold extends Error {
  readonly stop: LandingStop;
  constructor(stop: LandingStop) {
    super("ledger recheck hold");
    this.stop = stop;
  }
}

/** The queue under `enqueue`: the status command first, then GitHub's or the executable adapter's
 * queue receipt, with the ledger rechecked just before the mutation. */
function queue(
  ports: FinishPorts,
  a: LandArgs,
  run: { readonly current: PyObject; readonly live: PyObject; readonly saved: PyObject },
  plan: FinishPlan,
  {
    status,
    ledger,
    regime,
  }: { readonly status: string; readonly ledger: string; readonly regime: string },
): string | LandingStop {
  const { decision, attestation, suffix } = plan;
  const options = {
    regime,
    mergedResultCheck: plan.mergedCheck,
    reviewedBase: (a["base"] ?? null) as PyJson,
    repoDir: plan.repoDir,
    expectedPolicyBlob: plan.policyBlob,
    beforeMutate: () => {
      const stop = ports.recheck(a, ledger);
      if (stop !== null) throw new RecheckHold(stop);
    },
  };
  try {
    return heldOutput(ports.queue.out, (out) => {
      out("status: " + status);
      const q = ports.queue;
      const held: FinishPorts["queue"] = {
        files: q.files,
        locks: q.locks,
        context: q.context,
        out,
        forge: q.forge,
        repoDir: q.repoDir,
        isBaseInvariant: q.isBaseInvariant,
        verifyLiveRange: q.verifyLiveRange,
        validateEffect: q.validateEffect,
        ...(q.declared === undefined ? {} : { declared: q.declared }),
      };
      if (a["adapter"] !== "github")
        return (
          ports.queueExecutable(held, a, run.current, run.saved, decision, attestation, {
            ...options,
          }) + suffix
        );
      // Python prints the status line, then fails on `inputs["land"]`.
      if (plan.land === undefined) throw new PyKeyError("'land'");
      const { live } = run;
      const outcome = ports.queueGithub(held, a, live, live, decision, attestation, plan.land, {
        ...options,
      });
      return `${outcome === "" ? "queued" : outcome}; run the status command above${suffix}`;
    });
  } catch (error) {
    if (error instanceof RecheckHold) return error.stop;
    throw error;
  }
}

/** `execute_queue_or_merge`: the action that passed, or the ledger recheck's hold. */
export function executeQueueOrMerge(
  ports: FinishPorts,
  a: LandArgs,
  preflight: LandingPreflight,
  saved: PyObject,
  plan: FinishPlan,
  commands: FinishCommands,
): string | LandingStop {
  const { files, context, locks } = ports.queue;
  const { current } = preflight;
  const status = statusAttestation(plan.attestation);
  const operation = plan.useQueue ? "queue" : a["operation"];
  const head = at(current, "head");
  if (typeof operation !== "string" || typeof head !== "string")
    throw new Defer("an operation or a head that is not text");
  // The queue functions take `regime` as text.
  const regime = plan.useQueue ? plan.regime : "auto";
  if (typeof regime !== "string") throw new Defer("a merge_queue_checks policy that is not text");
  const ledger = defaultLedger(files, a, context);
  const landed = { done: false };
  const action = locks.lock(targetLockPath(files, ledger, at(current, "target")), () => {
    const live = liveRange(ports, a, preflight, plan, { fresh: commands.fresh, status });
    const stop = ports.recheck(a, ledger);
    if (stop !== null) return stop;
    ports.queue.validateEffect(live);
    if (plan.decision.get("decision") === "queued")
      return `receipt confirms queued; check current status with ${commands.status}${plan.suffix}`;
    if (plan.useQueue)
      return queue(ports, a, { current, live, saved }, plan, {
        status: commands.status,
        ledger,
        regime,
      });
    // An adapter's call can write before it answers; GitHub's mutates only in its enqueue and its
    // direct merge refuses first. Past that point a Defer holds as the unknown outcome (G3).
    const github = a["adapter"] === "github";
    const call = { mutating: !github };
    const beforeMutate = () => void (call.mutating = true);
    try {
      ports.queue.forge(operation, live, {
        attestation: plan.attestation,
        ...(github ? { beforeMutate } : {}),
      });
    } catch (error) {
      if (!(error instanceof Defer) || !call.mutating) throw error;
      ports.queue.declared?.(error.message);
      throw github
        ? new QueueOutcomeUnknown(unread("GitHub enqueuePullRequest"))
        : new LandingRetry(unread(`forge adapter ${operation}`));
    }
    if (operation !== "queue" && ports.closing !== undefined) {
      try {
        closeLineage(ports.closing, preflight.item, saved, ports.queue.out);
      } catch {
        ports.queue.out(lineageNote("the closing failed"));
      }
    }
    landed.done = true;
    return (operation === "queue" ? "queued" : "merged") + plan.suffix;
  });
  // The advice runs with the lock released. The plan read it for every merge.
  const { advice } = plan;
  if (!landed.done || typeof action !== "string" || advice === null) return action;
  return action + adviceAfterMerge(() => ports.landingAdvice(a, head, advice));
}
