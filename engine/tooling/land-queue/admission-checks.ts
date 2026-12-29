import {
  DEFAULT_REQUIRED_PR_CHECKS,
  evaluatePrChecks,
  formatPrChecksPendingNote,
  formatPrChecksRejection,
} from "./pr-checks.ts";
import type { CheckRunSnapshot } from "./rest-reads.ts";
import type { PrCheckDecision, PullSnapshot } from "./types.ts";

const GRACE_MS = 45 * 60 * 1000;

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
    const [reason] = formatPrChecksRejection(pull.number, pull.headSha, "", checks.failed);
    return { kind: "eject", reason };
  }
  const note = formatPrChecksPendingNote(pull.number, checks.pending);
  if (Number.isFinite(pull.queuedAt) && now - pull.queuedAt >= GRACE_MS)
    return { kind: "eject", reason: `required PR checks timed out after 45 minutes: ${note}` };
  return { kind: "wait", reason: note };
}
