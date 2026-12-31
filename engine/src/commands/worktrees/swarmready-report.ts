/** What a run's rows mean: which checkouts `--path` may retire and the one line worth showing. */
import * as fs from "node:fs";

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

const control = pythonRegex(String.raw`[\x00-\x1f\x7f]+`);
const notice = pythonRegex(String.raw`^(ownership: )?note:`);

/** Whether `swarmready` could not use the ownership answer for any checkout. */
const unowned = (rows: SwarmreadyRow[]): boolean =>
  rows.some((row) => row.ownership === "unknown") &&
  rows.every((row) => row.ownership === undefined || row.ownership === "unknown");

/** The last failures the ownership command reported, on one bounded line. */
function ownershipFailure(path: string): string {
  let text = "";
  try {
    text = fs.readFileSync(path, "utf8");
  } catch {
    // The command never started.
  }
  const lines = text.split("\n").map((line) => line.split(control).join(" ").trim());
  const failures = lines.filter((line) => line !== "" && !notice.test(line));
  const shown = failures.slice(-2).join(" | ").slice(0, 600);
  return shown === "" ? "SwarmReady rejected the ownership answer or it timed out" : shown;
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
  if (unowned(answer.rows))
    return `${prefix} ownership unknown, every checkout is kept: ${ownershipFailure(run.ownershipErrors)}`;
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
