/**
 * Retires worktrees through `swarmready` only. This module never removes anything itself: a
 * missing, unverified, failed or slow binary keeps every worktree it has not already retired.
 *
 * `swarmready worktree retire` previews without `--apply`, except under `--mode auto`, so every
 * explicit retirement passes it. macOS lists through `inventory` and retires one `--path` per
 * call.
 */
import { resolve } from "node:path";

import { ASSETS_ENV } from "../../core/assets.ts";
import { messageOf, removeScratch } from "../../installer/files.ts";
import { shellQuote } from "../../supervision/text.ts";
import { checkoutRoot } from "../selection/io.ts";
import { locateInstalled, locateSwarmready, type Located } from "./swarmready-bin.ts";
import {
  call,
  type Answer,
  type RetireRequest,
  type Run,
  type SwarmreadyRow,
} from "./swarmready-call.ts";
import { configure, createScratch, registered, userPreferences } from "./swarmready-config.ts";
import { candidates, isRetired, lineFor, nonUtf8 } from "./swarmready-report.ts";
import { readWorktreePolicy, type WorktreePolicy } from "./worktree-policy.ts";

export { sessionsCommandEnv } from "./ownership-source.ts";
export type { RetireRequest, SwarmreadyRow } from "./swarmready-call.ts";

export type RetireReport = {
  /** False when `swarmready` did not answer, or an automatic run failed; `line` says why. */
  ok: boolean;
  rows: SwarmreadyRow[];
  retired: number;
  /** At most one `action:` or `note:` line. */
  line?: string;
  /** A `retire` that the user or the policy turned off. */
  disabled?: true;
  /** `swarmready` answered with an error. */
  failed?: true;
};

/** Rows the request's filters select; `swarmready` cannot filter an inventory by branch. */
function filtered(run: Run, rows: SwarmreadyRow[]): SwarmreadyRow[] {
  const { branch, detached } = run.request;
  // It blocks every worktree, so it is read before the filter can drop its row.
  run.nonUtf8 ||= nonUtf8(rows);
  return rows.filter(
    (row) =>
      (branch === undefined || row.branch === branch) &&
      (detached !== true || (row.branch === null && row.reason !== "primary-checkout")),
  );
}

/**
 * A read-only listing. A Linux `retire` preview reads the same trusted policy as apply. Only
 * the unscoped preview can refresh the advisory.
 */
function preview(run: Run, retireVerdicts: boolean): Answer {
  const { path, detached } = run.request;
  const selected = path !== undefined ? ["--path", path] : detached === true ? ["--detached"] : [];
  const useRetire = retireVerdicts && !run.darwin && (path === undefined || !run.nonUtf8);
  const answer = call(run, useRetire ? "retire" : "inventory", selected);
  // Preserve inventory's failed lookup for an unregistered path in a manual listing.
  if (
    useRetire &&
    path !== undefined &&
    run.request.operation === "preview" &&
    answer.unanswered !== true &&
    answer.failure === undefined &&
    answer.rows.length === 1 &&
    answer.rows[0]?.verdict === "keep" &&
    answer.rows[0].reason === "registration-missing"
  )
    throw new Error(
      `registration-missing: --path must match a registered worktree in --repo-dir. Next: git -C ${shellQuote(run.root)} worktree list --porcelain`,
    );
  const rows = filtered(run, answer.rows);
  if (answer.unanswered !== true) return { rows, failure: answer.failure };
  return { rows: rows.filter(isRetired), failure: answer.failure, unanswered: true };
}

/**
 * A call that may retire. Once it started, an answer outside the contract says nothing about what
 * was removed, so it is indeterminate; only the retirements it confirms stay.
 */
function mutate(run: Run, args: string[]): Answer {
  const unknown = (cause: string) =>
    `retirement outcome is indeterminate (${cause}); check git worktree list, then rerun`;
  try {
    const answer = call(run, "retire", args);
    if (answer.unanswered !== true) return answer;
    const confirmed = answer.rows.filter(isRetired);
    return { rows: confirmed, failure: unknown(String(answer.failure)), unanswered: true };
  } catch (error) {
    return { rows: [], failure: unknown(messageOf(error)), unanswered: true };
  }
}

/** A row for each target the failed call was asked about and did not confirm. */
function unconfirmed(answer: Answer, targets: string[]): SwarmreadyRow[] {
  const answered = new Set<string>();
  for (const row of answer.rows) if (row.path !== undefined) answered.add(row.path);
  const message = String(answer.failure);
  return targets
    .filter((path) => !answered.has(path))
    .map((path): SwarmreadyRow => ({
      verdict: "indeterminate",
      reason: "indeterminate",
      message,
      path,
    }));
}

/** `--apply --path` leaves the advisory alone, so an unfiltered preview refreshes it. */
function refresh(run: Run): void {
  try {
    call(run, "retire", []);
  } catch {
    // The advisory expires by itself; a failed refresh changes no verdict.
  }
}

/**
 * Retires the listed checkouts: one call on Linux, one call each on macOS. A call that fails or
 * does not answer is the last one.
 */
function apply(run: Run, paths: string[]): Answer {
  const groups = run.darwin ? paths.map((path) => [path]) : [paths];
  const flags = ["--apply"];
  if (run.darwin) flags.push("--process-visibility", "same-uid-visible");
  // `--mode auto` keeps the checkouts that opt out of automatic retirement.
  if (run.request.mode === "auto") flags.push("--mode", "auto");
  const rows: SwarmreadyRow[] = [];
  let failure: string | undefined;
  let unanswered = false;
  for (const group of groups) {
    const answer = mutate(run, [...group.flatMap((path) => ["--path", path]), ...flags]);
    rows.push(...answer.rows);
    failure = answer.failure;
    if (answer.unanswered === true) {
      unanswered = true;
      rows.push(...unconfirmed(answer, group));
    }
    if (failure !== undefined) break;
  }
  return { rows, failure, unanswered };
}

/** Read again after a listing, which may have set the flag. */
const blocked = (run: Run): boolean => run.nonUtf8;

/** An automatic retire that leaves the selection to `swarmready`. */
function automatic(run: Run): Answer {
  const { branch, detached } = run.request;
  const scoped: string[] = ["--mode", "auto"];
  if (branch !== undefined) scoped.push("--branch", branch);
  if (detached === true) scoped.push("--detached");
  const answer = mutate(run, scoped);
  // Unfiltered `--mode auto` refreshes the advisory itself; `--branch` does not.
  if (branch !== undefined && answer.rows.some(isRetired)) refresh(run);
  const target = branch === undefined ? undefined : run.branches.get(branch);
  if (answer.unanswered !== true || target === undefined) return answer;
  return { ...answer, rows: [...answer.rows, ...unconfirmed(answer, [target])] };
}

function retire(run: Run, policy: WorktreePolicy): Answer {
  const { mode, path, branch } = run.request;
  const unfiltered = path === undefined && branch === undefined;
  if (run.nonUtf8) return preview(run, unfiltered);
  if (mode === "auto") {
    if (policy.retire !== "auto" || run.darwin) return preview(run, branch === undefined);
    if (path === undefined) return automatic(run);
  }
  if (path !== undefined) {
    const answer = apply(run, [path]);
    if (answer.rows.some(isRetired)) refresh(run);
    return answer;
  }
  const listed = preview(run, true);
  // A listing that needs recovery authorizes no retirement.
  if (listed.failure !== undefined) return listed;
  const paths = blocked(run) ? [] : candidates(run, listed.rows);
  if (paths.length === 0) return listed;
  const answer = apply(run, paths);
  if (answer.rows.some(isRetired)) refresh(run);
  const done = new Set<string>();
  for (const row of answer.rows) if (row.path !== undefined) done.add(row.path);
  const kept = listed.rows.filter((row) => row.path === undefined || !done.has(row.path));
  return { ...answer, rows: [...kept, ...answer.rows] };
}

function reportOf(run: Run, policy: WorktreePolicy, answer: Answer): RetireReport {
  const line = lineFor(run, policy, answer);
  return {
    ok:
      answer.unanswered !== true && !(run.request.mode === "auto" && answer.failure !== undefined),
    rows: answer.rows,
    retired: answer.rows.filter(isRetired).length,
    ...(line === undefined ? {} : { line }),
    ...(answer.failure === undefined ? {} : { failed: true }),
  };
}

const prefixOf = (request: RetireRequest): string =>
  request.mode === "auto" ? "note:" : "action:";
const stopped = (line: string): RetireReport => ({ ok: false, rows: [], retired: 0, line });

function crashed(request: RetireRequest, error: unknown): RetireReport {
  const cause = messageOf(error).replaceAll("\n", " ");
  return stopped(
    `${prefixOf(request)} worktrees could not be retired (${cause}); orch removes nothing itself; check git worktree list, then rerun`,
  );
}

/** What is decided before a binary is located: the report, or the run that needs one. */
type Prepared =
  | { report: RetireReport }
  | { env: NodeJS.ProcessEnv; finish: (located: Located) => RetireReport };

function prepare(request: RetireRequest): Prepared {
  const prefix = prefixOf(request);
  const env: NodeJS.ProcessEnv = {
    ...(request.env ?? process.env),
    [ASSETS_ENV]: resolve(request.assetsFile),
  };
  const root = checkoutRoot(request.repoDir, env);
  const read = readWorktreePolicy(request.assetsFile, root);
  if (!read.ok) return { report: stopped(read.action.replace("action:", prefix)) };
  const { policy } = read;
  const git = registered(root, env);
  const user = userPreferences(env, git.roots);
  const offBy =
    policy.offBy ?? (user.retire === "off" ? "retire in swarmready/worktree.json" : undefined);
  if (request.operation === "retire" && offBy !== undefined) {
    const line = `${prefix} retirement disabled; set ${offBy} to advise to enable it`;
    return { report: { ...stopped(line), disabled: true } };
  }
  const finish = (located: Located): RetireReport => {
    if (!located.ok) return stopped(located.message);
    // An unknown binary may only answer a manual query.
    if (located.unverified === true && (request.mode === "auto" || request.operation === "retire"))
      return stopped(
        `${prefix} AO_SWARMREADY_BIN has no verifiable version, so nothing is retired; unset it or point it at a released swarmready, then rerun`,
      );
    const dir = createScratch();
    try {
      const run: Run = {
        request,
        env: { ...env, AO_SWARMREADY_BIN: located.path },
        binary: located.path,
        root,
        darwin: request.platform === "darwin",
        nonUtf8: git.nonUtf8,
        branches: git.branches,
        ...configure(dir, root, policy, request, env, user),
      };
      const path = request.path === undefined ? undefined : resolve(request.path);
      run.request = path === undefined ? request : { ...request, path };
      const answer =
        request.operation === "retire"
          ? retire(run, policy)
          : preview(run, offBy === undefined && request.branch === undefined);
      return reportOf(run, policy, answer);
    } finally {
      removeScratch(dir);
    }
  };
  return { env, finish };
}

const onHost = (input: RetireRequest): RetireRequest => ({
  ...input,
  platform: input.platform ?? process.platform,
});

/** Lists or retires the worktrees of a repository through the pinned `swarmready`. */
export async function retireWorktrees(input: RetireRequest): Promise<RetireReport> {
  const request = onHost(input);
  try {
    const ready = prepare(request);
    if ("report" in ready) return ready.report;
    const locate = request.locate ?? ((mode, env) => locateSwarmready({ mode, env }));
    return ready.finish(await locate(request.mode, ready.env));
  } catch (error) {
    return crashed(request, error);
  }
}

/** `retireWorktrees` with an installed binary only: it never downloads and never awaits. */
export function retireInstalled(input: RetireRequest): RetireReport {
  const request = onHost(input);
  try {
    const ready = prepare(request);
    if ("report" in ready) return ready.report;
    return ready.finish(locateInstalled({ mode: request.mode, env: ready.env }));
  } catch (error) {
    return crashed(request, error);
  }
}
