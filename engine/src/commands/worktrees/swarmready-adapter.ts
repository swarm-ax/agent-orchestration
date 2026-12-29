/**
 * Retires worktrees through `swarmready` only. This module never removes anything itself: a
 * missing, unverified, failed or slow binary keeps every worktree it has not already retired.
 *
 * `swarmready worktree retire` mutates with `--path` or `--branch` even without `--apply`, so a
 * filtered preview uses `inventory`. macOS 0.14.2 retires one `--path` per call and nothing else.
 */
import { resolve } from "node:path";

import { ASSETS_ENV } from "../../core/assets.ts";
import { messageOf, removeScratch } from "../../installer/files.ts";
import { checkoutRoot } from "../selection/io.ts";
import { locateSwarmready } from "./swarmready-bin.ts";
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

export type RetireReport = {
  /** False when `swarmready` did not answer, or an automatic run failed; `line` says why. */
  ok: boolean;
  rows: SwarmreadyRow[];
  retired: number;
  /** At most one `action:` or `note:` line. */
  line?: string;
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
 * A read-only listing. `bulk` lists through a Linux `retire` preview without a selector, the only
 * listing with `retire` verdicts; it also refreshes the advisory.
 */
function preview(run: Run, bulk: boolean): Answer {
  const { path, detached } = run.request;
  const selected = detached === true ? ["--detached"] : [];
  const answer =
    bulk && !run.darwin && path === undefined
      ? call(run, "retire", selected)
      : call(run, "inventory", path === undefined ? selected : ["--path", path]);
  return { rows: filtered(run, answer.rows), failure: answer.failure };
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
  const flags = run.darwin ? ["--process-visibility", "same-uid-visible"] : ["--apply"];
  // `--mode auto` keeps the checkouts that opt out of automatic retirement.
  if (run.request.mode === "auto") flags.push("--mode", "auto");
  const rows: SwarmreadyRow[] = [];
  let failure: string | undefined;
  let unanswered = false;
  for (const group of groups) {
    let answer: Answer;
    try {
      answer = call(run, "retire", [...group.flatMap((path) => ["--path", path]), ...flags]);
    } catch (error) {
      // The call may have removed something, so this group's outcome is unknown.
      const cause = `${messageOf(error)}; check git worktree list, then rerun`;
      const unknown = { verdict: "indeterminate", reason: "indeterminate", message: cause };
      rows.push(...group.map((path) => ({ ...unknown, path })));
      failure = cause;
      unanswered = true;
      break;
    }
    rows.push(...answer.rows);
    failure = answer.failure;
    if (failure !== undefined) break;
  }
  return { rows, failure, unanswered };
}

/** Read again after a listing, which may have set the flag. */
const blocked = (run: Run): boolean => run.nonUtf8;

function retire(run: Run, policy: WorktreePolicy): Answer {
  const { mode, path, branch, detached } = run.request;
  const unfiltered = path === undefined && branch === undefined;
  if (run.nonUtf8) return preview(run, unfiltered);
  if (mode === "auto") {
    if (policy.retire !== "auto" || run.darwin) return preview(run, branch === undefined);
    if (path === undefined) {
      const scope = branch === undefined ? [] : ["--branch", branch];
      if (detached === true) scope.push("--detached");
      const answer = call(run, "retire", ["--mode", "auto", ...scope]);
      // Unfiltered `--mode auto` refreshes the advisory itself; `--branch` does not.
      if (branch !== undefined && answer.rows.some(isRetired)) refresh(run);
      return answer;
    }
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
  const done = new Set(answer.rows.map((row) => row.path));
  const kept = listed.rows.filter((row) => !done.has(row.path));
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
  };
}

/** Lists or retires the worktrees of a repository through the pinned `swarmready`. */
export async function retireWorktrees(input: RetireRequest): Promise<RetireReport> {
  const platform = input.platform ?? process.platform;
  const request = { ...input, platform };
  const prefix = request.mode === "auto" ? "note:" : "action:";
  const stop = (line: string): RetireReport => ({ ok: false, rows: [], retired: 0, line });
  const env: NodeJS.ProcessEnv = {
    ...(request.env ?? process.env),
    [ASSETS_ENV]: resolve(request.assetsFile),
  };
  let dir: string | undefined;
  try {
    const root = checkoutRoot(request.repoDir, env);
    const read = readWorktreePolicy(request.assetsFile, root);
    if (!read.ok) return stop(read.action.replace("action:", prefix));
    const { policy } = read;
    const git = registered(root, env);
    const user = userPreferences(env, git.roots, platform);
    const offBy =
      policy.offBy ?? (user.retire === "off" ? "retire in swarmready/worktree.json" : undefined);
    if (request.operation === "retire" && offBy !== undefined)
      return stop(`${prefix} retirement disabled; set ${offBy} to advise to enable it`);
    const locate = request.locate ?? ((mode, found) => locateSwarmready({ mode, env: found }));
    const located = await locate(request.mode, env);
    if (!located.ok) return stop(located.message);
    // An unknown binary may only answer a manual query.
    if (located.unverified === true && (request.mode === "auto" || request.operation === "retire"))
      return stop(
        `${prefix} AO_SWARMREADY_BIN has no verifiable version, so nothing is retired; unset it or point it at a released swarmready, then rerun`,
      );
    dir = createScratch();
    const run: Run = {
      request,
      env,
      binary: located.path,
      root,
      darwin: platform === "darwin",
      nonUtf8: git.nonUtf8,
      ...configure(dir, root, policy, request, env, user),
    };
    const path = request.path === undefined ? undefined : resolve(request.path);
    run.request = path === undefined ? request : { ...request, path };
    const answer =
      request.operation === "retire"
        ? retire(run, policy)
        : preview(run, offBy === undefined && request.branch === undefined);
    return reportOf(run, policy, answer);
  } catch (error) {
    const cause = messageOf(error).replaceAll("\n", " ");
    return stop(
      `${prefix} worktrees could not be retired (${cause}); orch removes nothing itself; check git worktree list, then rerun`,
    );
  } finally {
    if (dir !== undefined) {
      removeScratch(dir);
    }
  }
}
