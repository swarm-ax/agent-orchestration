import { GitHubError, isRateLimitDetail } from "./github.ts";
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
const MAX_ERROR_DETAIL_CHARS = 240;
const clip = (text: string) =>
  text.length <= MAX_ERROR_DETAIL_CHARS ? text : `${text.slice(0, MAX_ERROR_DETAIL_CHARS - 3)}...`;

function describeReadError(error: unknown): string {
  if (error instanceof GitHubError) {
    const detail = clip(oneLine(error.message));
    if (error.status > 0)
      return detail === "" ? `HTTP ${error.status}` : `HTTP ${error.status}: ${detail}`;
    return detail === "" ? "network error" : `network error: ${detail}`;
  }
  if (error instanceof Error) {
    const message = clip(oneLine(error.message));
    const kind = oneLine(error.name);
    if (kind !== "" && kind !== "Error") return message === "" ? kind : `${kind}: ${message}`;
    return message || "Error";
  }
  return clip(oneLine(String(error))) || "unknown error";
}

function classifyReadError(error: unknown): "auth" | "client" | "transient" {
  if (!(error instanceof GitHubError)) return "transient";
  const { status, rateLimited, message } = error;
  if (status === 401) return "auth";
  if (status === 403) return rateLimited || isRateLimitDetail(message) ? "transient" : "auth";
  if (status === 408 || status === 429) return "transient";
  if (status >= 400 && status < 500) return "client";
  return "transient";
}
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
  } catch (error) {
    const detail = describeReadError(error);
    const kind = classifyReadError(error);
    if (kind === "auth" && error instanceof GitHubError) {
      throw new GitHubError(
        error.status,
        oneLine(
          `required PR checks read failed for #${pull.number} (${detail}); check queue token checks: read permission and re-run the land-queue workflow`,
        ),
      );
    }
    if (kind === "client" && error instanceof GitHubError) {
      return {
        kind: "eject",
        reason: oneLine(
          `required PR checks read failed (HTTP ${error.status}); verify commit ${pull.headSha} exists and token can read check runs, then re-enqueue with node engine/tooling/land-queue/cli.ts enqueue ${pull.number} --head ${pull.headSha}`,
        ),
      };
    }
    return {
      kind: "wait",
      reason: oneLine(`required PR checks unavailable (${detail}); retry on the next queue turn`),
    };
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
