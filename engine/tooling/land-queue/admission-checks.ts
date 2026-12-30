import {
  DEFAULT_REQUIRED_PR_CHECKS,
  evaluatePrChecks,
  formatPrChecksPendingNote,
  formatPrChecksRejection,
  latestCheckRuns,
  oneLine,
} from "./pr-checks.ts";
import type { CheckRunSnapshot } from "./rest-reads.ts";
import type { PrCheckDecision, PullSnapshot } from "./types.ts";

const GRACE_MS = 45 * 60 * 1000;
const parsed = (iso: string | null | undefined) =>
  iso === null || iso === undefined || iso === "" ? NaN : Date.parse(iso);

function graceAnchor(
  queuedAt: number,
  runs: readonly CheckRunSnapshot[],
  pending: readonly { name: string }[],
): number {
  const latest = latestCheckRuns(runs);
  let anchor = queuedAt;
  let needsCompletedFallback = false;
  for (const { name } of pending) {
    const started = parsed(latest.get(name)?.startedAt);
    if (Number.isFinite(started)) anchor = Math.max(anchor, started);
    else needsCompletedFallback = true;
  }
  if (needsCompletedFallback) {
    for (const run of runs) {
      const completed = parsed(run.completedAt);
      if (Number.isFinite(completed)) anchor = Math.max(anchor, completed);
    }
  }
  return anchor;
}

export async function checkAdmission(
  pull: PullSnapshot,
  read: (head: string) => Promise<CheckRunSnapshot[]>,
  now: number,
  required: readonly string[] = DEFAULT_REQUIRED_PR_CHECKS,
): Promise<PrCheckDecision> {
  let runs: CheckRunSnapshot[];
  try {
    runs = await read(pull.headSha);
  } catch {
    return { kind: "wait", reason: "required PR checks unavailable; retry on the next queue turn" };
  }
  const checks = evaluatePrChecks(runs, required);
  if (checks.status === "passed") return { kind: "pass", reason: "" };
  if (checks.status === "failed") {
    const [rejected, next] = formatPrChecksRejection(pull.number, pull.headSha, "", checks.failed);
    return { kind: "eject", reason: `${rejected}; ${next}` };
  }
  const anchor = graceAnchor(pull.queuedAt, runs, checks.pending);
  if (Number.isFinite(pull.queuedAt) && now - anchor >= GRACE_MS) {
    const items = checks.pending.map(({ name, state }) => `${name}=${state}`).join(", ");
    return {
      kind: "eject",
      reason: oneLine(
        `required PR checks timed out after 45 minutes (${items}); verify why checks did not finish and re-enqueue with node engine/tooling/land-queue/cli.ts enqueue ${pull.number} --head ${pull.headSha}`,
      ),
    };
  }
  return { kind: "wait", reason: formatPrChecksPendingNote(pull.number, checks.pending) };
}
