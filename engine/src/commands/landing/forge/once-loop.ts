// F15.12, `_execute_one_call`'s loop: the deadline and the policy blob, the attempt marker's path,
// then each attempt under the target's landing lock (bounded by the deadline), and under
// --wait-checks the backoff that retries pending checks until the deadline.
import { Defer } from "../../review/report-text.ts";
import { PendingRequiredChecks, QueueOutcomeUnknown, UndecidedRequiredChecks } from "./errors.ts";
import { attemptMarkerPath, targetLockPath } from "./markers.ts";
import { attemptOnce } from "./once-attempt.ts";
import type { OneCallPlan } from "./once-plan.ts";
import type { OneCallInput, OneCallPorts } from "./once-ports.ts";
import { checkDeadline, pendingNames, type OneCallRun, UNFINISHED } from "./once-run.ts";
import { policyBlobOidLocal } from "./policy-blob.ts";
import { boundedLock, PyTimeoutError } from "./state-files.ts";
import type { SleepClock } from "./state-files.ts";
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
  const key: Parameters<typeof attemptMarkerPath>[2] = [
    adapter,
    plan.target,
    plan.baseRef,
    plan.head,
    operation,
  ];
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
    stage: { effected: false, mutating: false },
  };
}

/** No Defer past the call's first effect: Python would rerun on another world. One before this
 * attempt's queue or merge writes its marker holds on the last pending names (#1737 R2); one after
 * holds as Python's next run reads the pending marker it leaves (G3). */
function undecided(run: OneCallRun, error: unknown): unknown {
  const { effected, mutating } = run.stage;
  if (error instanceof UndecidedRequiredChecks) run.ports.declared?.(error.reason);
  if (!(error instanceof Defer) || !effected) return error;
  run.ports.declared?.(error.message);
  return mutating
    ? new QueueOutcomeUnknown(UNFINISHED)
    : new UndecidedRequiredChecks(run.head, pendingNames(run), error.message);
}

/** The attempts until one queues or merges, or a recheck holds; pending checks raise once the
 * deadline passes, or at once without --wait-checks. */
export function attempts(
  ports: OneCallPorts,
  a: OneCallRun["a"],
  input: OneCallInput,
  plan: OneCallPlan,
): ReturnType<typeof attemptOnce> {
  const [base, ceiling, budget] = waitChecksConfig(ports.context.env);
  const given = plan.givenDeadline;
  const deadline =
    plan.waitChecks && given === undefined ? ports.clock.monotonic() + budget : given;
  const run = oneCallRun(ports, a, input, plan, deadline);
  // A sleep, the lock's or the backoff's, moves the clock the deadline runs on.
  const clock: SleepClock = {
    monotonic: () => ports.clock.monotonic(),
    sleep: (seconds) => {
      run.stage.effected = true;
      ports.clock.sleep(seconds);
    },
  };
  let delay = base;
  let regime = plan.regime;
  for (;;) {
    checkDeadline(run);
    run.stage.mutating = false;
    try {
      const lock = targetLockPath(ports.files, plan.ledger, plan.target);
      return boundedLock(ports.locks, clock, lock, deadline, () => attemptOnce(run, regime));
    } catch (raised) {
      const error = undecided(run, raised);
      if (error instanceof PyTimeoutError)
        throw new PendingRequiredChecks(run.head, pendingNames(run));
      if (!(error instanceof PendingRequiredChecks)) throw error;
      run.lastPending.splice(0, run.lastPending.length, ...error.names);
      if (error instanceof UndecidedRequiredChecks) throw error;
      if (!plan.waitChecks || deadline === undefined || clock.monotonic() >= deadline) throw error;
      regime = "before-enqueue";
      const wait = Math.min(delay, Math.max(0, deadline - clock.monotonic()));
      if (wait > 0) clock.sleep(wait);
      if (clock.monotonic() >= deadline) throw error;
      delay = Math.min(ceiling, delay * 2);
    }
  }
}
