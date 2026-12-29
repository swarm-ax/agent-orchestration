/** What a run's rows mean: which checkouts `--path` may retire and the one line worth showing. */
import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote } from "../../supervision/text.ts";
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

/** What `--path` may retire. macOS inventory cannot see processes; `retire --path` can. */
export function candidates(run: Run, rows: SwarmreadyRow[]): string[] {
  return rows.flatMap((row) => {
    const unseen =
      run.darwin && row.reason === "unknown-checkout-process" && row.secondary === undefined;
    return (row.verdict === "retire" || unseen) && row.path !== undefined ? [row.path] : [];
  });
}

/** The one line worth showing, most urgent first. */
export function lineFor(run: Run, policy: WorktreePolicy, answer: Answer): string | undefined {
  const prefix = run.request.mode === "auto" ? "note:" : "action:";
  // Nothing below may say a checkout was kept when the outcome is unknown.
  if (answer.unanswered === true) return `${prefix} ${oneLine(String(answer.failure))}`;
  if (run.nonUtf8 || nonUtf8(answer.rows))
    return `action: a registered worktree has a non-UTF-8 name, so every worktree is kept (non-utf8-registration); run git -C ${shellQuote(run.root)} worktree list --porcelain -z | od -An -tx1, rename or remove it, then rerun`;
  for (const row of answer.rows) {
    const found = missingSource.exec(`${row.message ?? ""} ${row.next ?? ""}`);
    if (found !== null)
      return `action: worktrees kept (${row.reason}): container ${found[1]} has a missing bind-mount source; run docker inspect ${found[1]} (or podman), restore the source or stop that container, then rerun`;
  }
  if (answer.failure !== undefined) return `${prefix} ${oneLine(answer.failure)}`;
  // Static text: the query's output may quote private data, and a built command may not run as is.
  if (answer.rows.length > 0 && answer.rows.every((row) => row.ownership === "unknown"))
    return `${prefix} ownership unknown for every listed checkout; run orch worktrees ownership --repo-dir DIR --json with the same options to see why`;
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
