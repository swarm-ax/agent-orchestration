/** What a run's rows mean: which checkouts `--path` may retire and the one line worth showing. */
import { realpathSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote } from "../../supervision/text.ts";
import { missingSessionsAction, sessionsCommandEnv } from "./ownership-source.ts";
import type { Answer, Run, SwarmreadyRow } from "./swarmready-call.ts";
import type { WorktreePolicy } from "./worktree-policy.ts";

const missingSource = pythonRegex(
  String.raw`container ([A-Za-z0-9][\w.-]*) bind source could not be resolved`,
);
const oneLine = (text: string) => text.replaceAll("\r", " ").replaceAll("\n", " ");
export const nonUtf8 = (rows: SwarmreadyRow[]): boolean =>
  rows.some((row) => row.reason === "non-utf8-registration");
export const isRetired = (row: SwarmreadyRow): boolean =>
  row.verdict === "retired" || row.verdict === "already-retired";

/** Swarmready can report a canonical path when the caller uses a checkout alias. */
function matchesPath(requested: string, reported: string): boolean {
  if (requested === reported) return true;
  try {
    return realpathSync(requested) === reported;
  } catch {
    return false;
  }
}

function pathLookupNext(run: Run, row: SwarmreadyRow | undefined): string {
  return typeof row?.next === "string" && row.next.trim() !== ""
    ? row.next
    : `git -C ${shellQuote(run.root)} worktree list --porcelain`;
}

/** A complete reply can still identify the checkout even if part of the inspection failed. */
function failedPathAnswer(run: Run, path: string, answer: Answer, failure: string): Answer {
  if (answer.unanswered === true) throw new Error(failure);
  const matching = answer.rows.filter(
    (row) =>
      row.path !== undefined &&
      (row.verdict === "keep" || row.verdict === "retire") &&
      matchesPath(path, row.path),
  );
  const missing = matching.find((row) => row.reason === "registration-missing");
  if (missing !== undefined)
    return {
      rows: [],
      failure: `registration-missing. Run ${pathLookupNext(run, missing)}`,
      unanswered: true,
    };
  const [row] = matching;
  if (matching.length !== 1 || row === undefined) throw new Error(failure);
  const kept =
    row.verdict === "keep"
      ? row
      : {
          ...row,
          verdict: "keep",
          reason: "inspection-incomplete",
          next: pathLookupNext(run, undefined),
        };
  return { rows: [kept], failure };
}

export function requirePathVerdict(run: Run, path: string, answer: Answer): Answer {
  if (answer.failure !== undefined) return failedPathAnswer(run, path, answer, answer.failure);
  const [first] = answer.rows;
  const problem = answer.rows.find(
    (row) => row.path === undefined || row.reason === "registration-missing",
  );
  if (
    problem === undefined &&
    answer.rows.length === 1 &&
    first?.path !== undefined &&
    (first.verdict === "keep" || first.verdict === "retire") &&
    matchesPath(path, first.path)
  )
    return answer;

  const next = pathLookupNext(run, problem ?? first);
  if (problem?.reason === "registration-missing")
    throw new Error(
      `registration-missing: --path must match a registered worktree in --repo-dir. Next: ${next}`,
    );
  const detail =
    problem?.reason ?? "swarmready did not return one verdict for the requested checkout";
  const message = typeof problem?.message === "string" ? `${detail}: ${problem.message}` : detail;
  throw new Error(`${message}${message.endsWith(".") ? "" : "."} Next: ${next}`);
}

/** What `--path` may retire. macOS inventory cannot see processes; `retire --path` can. */
export function candidates(run: Run, rows: SwarmreadyRow[]): string[] {
  return rows.flatMap((row) => {
    const unseen =
      run.darwin && row.reason === "unknown-checkout-process" && row.secondary === undefined;
    return (row.verdict === "retire" || unseen) && row.path !== undefined ? [row.path] : [];
  });
}

function missingRegistration(run: Run, rows: SwarmreadyRow[]): string | undefined {
  if (run.request.path === undefined) return undefined;
  const missing = rows.find((row) => row.reason === "registration-missing");
  if (missing === undefined) return undefined;
  const next =
    typeof missing.next === "string" && missing.next !== ""
      ? oneLine(missing.next)
      : `git -C ${shellQuote(run.root)} worktree list --porcelain`;
  return `registration-missing. Run ${next}`;
}

function lookupFailure(run: Run, answer: Answer): string | undefined {
  // Nothing below may say a checkout was kept when the outcome is unknown.
  if (answer.unanswered === true) return oneLine(String(answer.failure));
  const scopedPreview = run.request.operation === "preview" && run.request.path !== undefined;
  if (scopedPreview && answer.failure !== undefined) return oneLine(answer.failure);
  return missingRegistration(run, answer.rows);
}

/** The one line worth showing, most urgent first. */
export function lineFor(run: Run, policy: WorktreePolicy, answer: Answer): string | undefined {
  const prefix = run.request.mode === "auto" ? "note:" : "action:";
  const failure = lookupFailure(run, answer);
  if (failure !== undefined) return `${prefix} ${failure}`;
  if (run.nonUtf8 || nonUtf8(answer.rows))
    return `action: a registered worktree has a non-UTF-8 name, so every worktree is kept (non-utf8-registration); run git -C ${shellQuote(run.root)} worktree list --porcelain -z | od -An -tx1, rename or remove it, then rerun`;
  for (const row of answer.rows) {
    const found = missingSource.exec(`${row.message ?? ""} ${row.next ?? ""}`);
    if (found !== null)
      return `action: worktrees kept (${row.reason}): container ${found[1]} has a missing bind-mount source; run docker inspect ${found[1]} (or podman), restore the source or stop that container, then rerun`;
  }
  if (answer.failure !== undefined) return `${prefix} ${oneLine(answer.failure)}`;
  if (
    run.request.sessionsFile === undefined &&
    run.env[sessionsCommandEnv] === undefined &&
    answer.rows.some((row) => row.ownership === "snapshot")
  )
    return `${prefix} ${missingSessionsAction}`;
  if (run.request.operation !== "retire" || run.request.mode !== "auto") return undefined;
  if (policy.retire !== "auto")
    return "note: retirement is not automatic under this policy; every worktree is kept";
  if (!run.darwin) return undefined;
  const paths = candidates(run, answer.rows);
  if (paths.length === 0) return undefined;
  const shown = paths.slice(0, 5).map(shellQuote).join(" ");
  const more = paths.length > 5 ? ` (+${paths.length - 5} more)` : "";
  return `note: macOS does not retire automatically; kept as candidates pending a process check: ${shown}${more}; retire each with orch worktrees --retire --path <checkout>`;
}
