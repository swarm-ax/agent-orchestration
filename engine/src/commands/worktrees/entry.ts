/**
 * `orch worktrees`: lists or retires linked worktrees through `swarmready`. Engine only: there is
 * no Python fallback, and a failure keeps every worktree.
 */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { assetsPath, isGitStateEnv } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { shellQuote } from "../../supervision/text.ts";
import { canonicalHelp } from "../shared/canonical-help.ts";
import { githubRepoOf } from "./github-repo.ts";
import {
  retireWorktrees,
  sessionsCommandEnv,
  type RetireReport,
  type RetireRequest,
  type SwarmreadyRow,
} from "./swarmready-adapter.ts";
import { staleOverride } from "./worktree-policy.ts";

const usage =
  "usage: orch worktrees [--repo DIR] [--retire] [--branch BRANCH | --path DIR] [--adapter github] [--sessions-file PATH]";
const control = pythonRegex(String.raw`[\x00-\x1f\x7f]`);
const options = {
  repo: { type: "string" },
  "repo-dir": { type: "string" },
  retire: { type: "boolean" },
  branch: { type: "string" },
  path: { type: "string" },
  adapter: { type: "string" },
  "sessions-file": { type: "string" },
  assets: { type: "string" },
  full: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  // The parser's common flags; nothing here reads them.
  now: { type: "string" },
  catalog: { type: "string" },
  "idempotency-key": { type: "string" },
} as const;

/** One output line per checkout; a path with a control character cannot forge another line. */
function rowLine(row: SwarmreadyRow): string {
  const path = row.path ?? row.id ?? "-";
  const name = control.test(path) ? JSON.stringify(path) : shellQuote(path);
  const done = ["retire", "retired", "already-retired"].includes(row.verdict);
  return `${row.verdict} ${name}${done ? "" : " " + row.reason}`;
}

function exitCodeOf(report: RetireReport): number {
  if (report.disabled === true) return 0;
  return report.ok && report.failed !== true ? 0 : 1;
}

type Parsed = RetireRequest | "help" | { usageAction: string };
const refused = (action: string): Parsed => ({ usageAction: action });

type Values = ReturnType<typeof parseArgs<{ options: typeof options }>>["values"];

/** Why the flags cannot be run, or `undefined`. */
function objection(values: Values): string | undefined {
  const { branch, path, adapter } = values;
  if (values.repo !== undefined && values["repo-dir"] !== undefined)
    return "action: pass --repo or --repo-dir, not both";
  if (branch !== undefined && path !== undefined)
    return "action: pass --branch or --path, not both";
  if (adapter !== undefined && adapter !== "github")
    return "action: pass --adapter github or omit --adapter";
  if (values.retire === true && values["sessions-file"] !== undefined)
    return `action: omit --retire to preview with --sessions-file, or remove --sessions-file and set ${sessionsCommandEnv} for retirement`;
  if (
    [
      values.repo,
      values["repo-dir"],
      branch,
      path,
      values.assets,
      values["sessions-file"],
    ].includes("")
  )
    return "action: pass a non-empty value or omit the flag";
  if (Object.keys(process.env).some((key) => isGitStateEnv(key)))
    return "action: unset GIT_DIR, GIT_WORK_TREE and other git state variables, then rerun";
  return undefined;
}

function githubOverride(): boolean {
  return (process.env.GH_REPO ?? "") !== "" || (process.env.GH_HOST ?? "") !== "";
}

/** The request `args` ask for, or why they are refused. */
function requestOf(args: string[]): Parsed {
  const { values } = parseArgs({ args, options });
  if (values.help === true) return "help";
  const reason = objection(values);
  if (reason !== undefined) return refused(reason);
  const explicitGitHub = values.adapter === "github";
  const overrideAction = "action: unset GH_REPO and GH_HOST, then rerun";
  if (explicitGitHub && githubOverride()) return refused(overrideAction);
  const { branch, path } = values;
  const repoDir = resolve(values.repo ?? values["repo-dir"] ?? ".");
  const request: RetireRequest = {
    repoDir,
    operation: values.retire === true ? "retire" : "preview",
    mode: "manual",
    assetsFile: resolve(values.assets ?? assetsPath(process.env, homedir())),
  };
  if (branch !== undefined) request.branch = branch;
  if (path !== undefined) request.path = resolve(path);
  const sessionsFile = values["sessions-file"];
  if (sessionsFile !== undefined) request.sessionsFile = resolve(sessionsFile);
  let githubRepo: string | undefined;
  try {
    githubRepo = githubRepoOf(repoDir, process.env);
  } catch (error) {
    if (explicitGitHub) throw error;
    // The adapter reports checkout errors when it prepares the run.
  }
  if (explicitGitHub && githubRepo === undefined)
    return refused("action: --adapter github needs an origin on github.com; omit --adapter");
  if (githubRepo !== undefined) {
    if (githubOverride()) return refused(overrideAction);
    request.githubRepo = githubRepo;
  }
  return request;
}

export async function runWorktrees(args: string[]): Promise<number> {
  let request: ReturnType<typeof requestOf>;
  try {
    request = requestOf(args);
  } catch (error) {
    const cause = error instanceof Error ? error.message.replaceAll("\n", " ") : String(error);
    process.stderr.write(`${usage}\naction: fix the arguments or the checkout (${cause})\n`);
    return 2;
  }
  if (request === "help") {
    process.stdout.write(
      (canonicalHelp("worktrees", ["--help"]) ?? usage + "\n") +
        `\n--sessions-file PATH    read a saved sessions snapshot for preview only\nSet ${sessionsCommandEnv} (JSON argv) to use session observations during retirement.\n`,
    );
    return 0;
  }
  if ("usageAction" in request) {
    process.stderr.write(`${usage}\n${request.usageAction}\n`);
    return 2;
  }
  const stale = staleOverride(request.assetsFile);
  if (stale !== undefined) process.stderr.write(stale + "\n");
  const report = await retireWorktrees(request);
  const lines = [...report.rows.map(rowLine), report.line ?? "action: ok"];
  process.stdout.write(lines.join("\n") + "\n");
  return exitCodeOf(report);
}
