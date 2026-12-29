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
import { configure, createScratch, userPreferences } from "./swarmready-config.ts";
import { candidates, isRetired, lineFor } from "./swarmready-report.ts";
import { readWorktreePolicy, type WorktreePolicy } from "./worktree-policy.ts";

export type RetireReport = {
  /** False when `swarmready` did not answer; then `line` says why. */
  ok: boolean;
  rows: SwarmreadyRow[];
  retired: number;
  /** At most one `action:` or `note:` line. */
  line?: string;
};

/** Rows the request's filters select; `swarmready` cannot filter an inventory by branch. */
function filtered(run: Run, rows: SwarmreadyRow[]): SwarmreadyRow[] {
  const { branch, detached } = run.request;
  return rows.filter(
    (row) =>
      (branch === undefined || row.branch === branch) &&
      (detached !== true || (row.branch === null && row.reason !== "primary-checkout")),
  );
}

/** A read-only listing. Only an unfiltered Linux `retire` preview also refreshes the advisory. */
function preview(run: Run, allowBulk: boolean): Answer {
  const { path, branch, detached } = run.request;
  const selected = detached === true ? ["--detached"] : [];
  if (allowBulk && !run.darwin && path === undefined && branch === undefined)
    return call(run, "retire", selected);
  const answer = call(run, "inventory", path === undefined ? selected : ["--path", path]);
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

/** Retires the listed checkouts: one call on Linux, one call each on macOS. */
function apply(run: Run, paths: string[]): Answer {
  const groups = run.darwin ? paths.map((path) => [path]) : [paths];
  const flags = run.darwin ? ["--process-visibility", "same-uid-visible"] : ["--apply"];
  // `--mode auto` keeps the checkouts that opt out of automatic retirement.
  if (run.request.mode === "auto") flags.push("--mode", "auto");
  const rows: SwarmreadyRow[] = [];
  let failure: string | undefined;
  for (const group of groups) {
    const answer = call(run, "retire", [...group.flatMap((path) => ["--path", path]), ...flags]);
    rows.push(...answer.rows);
    failure ??= answer.failure;
  }
  return { rows, failure };
}

function retire(run: Run, policy: WorktreePolicy): Answer {
  const { mode, path, branch, detached } = run.request;
  if (mode === "auto") {
    if (policy.retire !== "auto" || run.darwin) return preview(run, !run.darwin);
    if (path === undefined) {
      const scope = branch === undefined ? [] : ["--branch", branch];
      if (detached === true) scope.push("--detached");
      const answer = call(run, "retire", ["--mode", "auto", ...scope]);
      // Unfiltered `--mode auto` refreshes the advisory itself; `--branch` does not.
      if (branch !== undefined && answer.rows.some(isRetired)) refresh(run);
      return answer;
    }
  }
  let paths = path === undefined ? [] : [path];
  if (path === undefined) {
    const listed = preview(run, branch === undefined);
    const blocked = listed.rows.some((row) => row.reason === "non-utf8-registration");
    paths = blocked ? [] : candidates(run, listed.rows);
    if (paths.length === 0) return listed;
    const answer = apply(run, paths);
    if (answer.rows.some(isRetired)) refresh(run);
    const done = new Set(answer.rows.map((row) => row.path));
    const kept = listed.rows.filter((row) => !done.has(row.path));
    return { rows: [...kept, ...answer.rows], failure: answer.failure ?? listed.failure };
  }
  const answer = apply(run, paths);
  if (answer.rows.some(isRetired)) refresh(run);
  return answer;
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
    const user = userPreferences(env);
    const offBy =
      policy.offBy ?? (user.retire === "off" ? "retire in swarmready/worktree.json" : undefined);
    if (request.operation === "retire" && offBy !== undefined)
      return stop(`${prefix} retirement disabled; set ${offBy} to advise to enable it`);
    const locate = request.locate ?? ((mode, found) => locateSwarmready({ mode, env: found }));
    const located = await locate(request.mode, env);
    if (!located.ok) return stop(located.message);
    if (request.mode === "auto" && located.unverified === true)
      return stop(
        "note: AO_SWARMREADY_BIN has no verifiable version, so nothing is retired automatically",
      );
    dir = createScratch();
    const run: Run = {
      request,
      env,
      binary: located.path,
      root,
      darwin: platform === "darwin",
      ...configure(dir, root, policy, request, env, user),
    };
    const path = request.path === undefined ? undefined : resolve(request.path);
    run.request = path === undefined ? request : { ...request, path };
    const answer =
      request.operation === "retire" ? retire(run, policy) : preview(run, offBy === undefined);
    const line = lineFor(run, policy, answer);
    return {
      ok: true,
      rows: answer.rows,
      retired: answer.rows.filter(isRetired).length,
      ...(line === undefined ? {} : { line }),
    };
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
