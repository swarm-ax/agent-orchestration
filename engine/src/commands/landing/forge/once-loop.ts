// F15.12, `_execute_one_call`'s loop: the deadline and the policy blob, the attempt marker's path,
// then each attempt under the target's landing lock (bounded by the deadline), and under
// --wait-checks the backoff that retries pending checks until the deadline.
import { PendingRequiredChecks } from "./errors.ts";
import { attemptMarkerPath, targetLockPath } from "./markers.ts";
import { attemptOnce } from "./once-attempt.ts";
import type { OneCallPlan } from "./once-plan.ts";
import type { OneCallInput, OneCallPorts } from "./once-ports.ts";
import { checkDeadline, pendingNames } from "./once-run.ts";
import type { OneCallRun } from "./once-run.ts";
import { policyBlobOidLocal } from "./policy-blob.ts";
import { boundedLock, PyTimeoutError } from "./state-files.ts";
import { waitChecksConfig } from "./wait-checks.ts";

/** The attempts' shared values; the policy blob read and the marker path's directory are the
 * call's first effects. */
function oneCallRun(
  ports: OneCallPorts,
  a: OneCallRun["a"],
  input: OneCallInput,
  plan: OneCallPlan,
  deadline: number | undefined,
): OneCallRun {
  const operation = input.useQueue ? "queue" : "merge";
  const adapter = (a["adapter"] ?? null) as string | null;
  const key = [adapter, plan.target, plan.baseRef, plan.head, operation];
  return {
    ...plan,
    ports,
    a,
    admission: input.admission,
    current: input.current,
    useQueue: input.useQueue,
    expectedBlob: policyBlobOidLocal(ports.git, plan.repoDir, plan.base, deadline ?? null),
    operation,
    markerPath: attemptMarkerPath(ports.files, plan.ledger, key),
    deadline,
    lastPending: [],
  };
}

/** The attempts until one queues or merges, or a recheck holds; pending checks raise once the
 * deadline passes, or at once without --wait-checks. */
export function attempts(
  ports: OneCallPorts,
  a: OneCallRun["a"],
  input: OneCallInput,
  plan: OneCallPlan,
): ReturnType<typeof attemptOnce> {
  const { clock } = ports;
  const [base, ceiling, budget] = waitChecksConfig(ports.context.env);
  const given = plan.givenDeadline;
  const deadline = plan.waitChecks && given === undefined ? clock.monotonic() + budget : given;
  const run = oneCallRun(ports, a, input, plan, deadline);
  let delay = base;
  let regime = plan.regime;
  for (;;) {
    checkDeadline(run);
    try {
      const lock = targetLockPath(ports.files, plan.ledger, plan.target);
      return boundedLock(ports.locks, clock, lock, deadline, () => attemptOnce(run, regime));
    } catch (error) {
      if (error instanceof PyTimeoutError)
        throw new PendingRequiredChecks(run.head, pendingNames(run));
      if (!(error instanceof PendingRequiredChecks)) throw error;
      run.lastPending.splice(0, run.lastPending.length, ...error.names);
      if (!plan.waitChecks || deadline === undefined || clock.monotonic() >= deadline) throw error;
      regime = "before-enqueue";
      const wait = Math.min(delay, Math.max(0, deadline - clock.monotonic()));
      if (wait > 0) clock.sleep(wait);
      if (clock.monotonic() >= deadline) throw error;
      delay = Math.min(ceiling, delay * 2);
    }
  }
}
