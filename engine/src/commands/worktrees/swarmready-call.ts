/** One `swarmready worktree` call and the shapes it answers with. */
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

import type { Exec } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { ownershipFailure, statusEnv, statusPrefix } from "./ownership-status.ts";
import type { Located } from "./swarmready-bin.ts";

export type RetireRequest = {
  repoDir: string;
  operation: "preview" | "retire";
  /** `auto` is an automatic trigger: it retires only under `retire: auto` and never blocks. */
  mode: "manual" | "auto";
  assetsFile: string;
  path?: string;
  branch?: string;
  detached?: boolean;
  sessionsFile?: string;
  defaultBranch?: string;
  githubRepo?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** One time limit that every call of this request shares, counted from the first one. */
  budgetMs?: number;
  /** Only a test passes these. */
  clock?: () => number;
  platform?: NodeJS.Platform;
  locate?: (mode: RetireRequest["mode"], env: NodeJS.ProcessEnv) => Promise<Located>;
  exec?: Exec;
};
export type SwarmreadyRow = {
  id?: string;
  path?: string;
  branch?: string | null;
  verdict: string;
  reason: string;
  message?: string;
  next?: string;
  secondary?: unknown;
  /** How `swarmready` read the ownership source: `unknown` when it could not use the answer. */
  ownership?: unknown;
};
export type Run = {
  request: RetireRequest;
  env: NodeJS.ProcessEnv;
  binary: string;
  root: string;
  darwin: boolean;
  common: string[];
  retireArgs: string[];
  scratch: string;
  /** A registration has a non-UTF-8 name: from git, or from any row before filtering. */
  nonUtf8: boolean;
  /** Each checked-out branch's path, read from git before any call. */
  branches: ReadonlyMap<string, string>;
  /** When the shared `budgetMs` ends; the first call sets it. */
  deadline?: number;
};
export type Answer = {
  rows: SwarmreadyRow[];
  failure?: string | undefined;
  /** A call did not answer in the contract's shape, so what it did is unknown. */
  unanswered?: boolean;
};

type Envelope = {
  data?: unknown;
  error?: { message?: unknown; nextAction?: unknown } | null;
};

const isName = (value: unknown) => typeof value === "string" && value !== "";

/** The fields that name a row's target may be absent, but never of another shape. */
function isRow(row: unknown): row is SwarmreadyRow {
  if (typeof row !== "object" || row === null) return false;
  const { verdict, reason, path, id, branch } = row as Record<string, unknown>;
  return (
    typeof verdict === "string" &&
    typeof reason === "string" &&
    (path === undefined || isName(path)) &&
    (id === undefined || isName(id)) &&
    (branch === undefined || branch === null || isName(branch))
  );
}

type Parsed = {
  /** The valid rows; `undefined` when `data` is not a list. */
  rows: SwarmreadyRow[] | undefined;
  /** At least one entry of `data` is not a row. */
  invalid: boolean;
  failure: string | undefined;
};

/** The rows and the error of one `--json` answer; `undefined` when it is not JSON. */
function answerOf(stdout: Uint8Array): Parsed | undefined {
  let found: Envelope | null;
  try {
    found = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout)) as Envelope | null;
  } catch {
    return undefined;
  }
  const data: unknown = found?.data;
  const failure = found?.error
    ? `${String(found.error.message)} Next: ${String(found.error.nextAction)}`
    : undefined;
  const rows = Array.isArray(data) ? data.filter(isRow) : undefined;
  const invalid = Array.isArray(data) && rows?.length !== data.length;
  return { rows, invalid, failure };
}

/** The limit of the next call: its own, cut to what is left of the shared budget. */
function limitOf(run: Run, command: string): number {
  const { request } = run;
  const own = request.timeoutMs ?? (request.mode === "auto" ? 120_000 : 600_000);
  if (request.budgetMs === undefined) return own;
  // Monotonic, in whole milliseconds: a wall-clock step must not move the deadline.
  const now = request.clock === undefined ? Math.floor(performance.now()) : request.clock();
  run.deadline ??= now + request.budgetMs;
  const left = run.deadline - now;
  if (left <= 0) throw new Error(`no time is left for swarmready ${command}`);
  return Math.min(own, left);
}

/**
 * One `swarmready worktree` call. Exit 1 still answers with rows; rows with another exit status,
 * or beside an invalid entry, are `unanswered`, and an answer without a list throws.
 */
export function call(run: Run, command: "retire" | "inventory", args: string[]): Answer {
  const exec = run.request.exec ?? spawnTextExec;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(run.env)) if (value !== undefined) env[key] = value;
  const status = mkdtempSync(join(run.scratch, statusPrefix));
  env[statusEnv] = status;
  const retireArgs = command === "retire" ? run.retireArgs : [];
  const outcome = exec({
    file: run.binary,
    args: [
      "worktree",
      command,
      "--repo-dir",
      run.root,
      ...run.common,
      ...retireArgs,
      ...args,
      "--json",
    ],
    cwd: run.root,
    env,
    timeoutMs: limitOf(run, command),
    input: new Uint8Array(0),
  });
  if (outcome.kind === "timeout") throw new Error(`swarmready ${command} timed out`);
  if (outcome.kind === "error") throw new Error(outcome.message);
  const found = answerOf(outcome.stdout);
  if (found === undefined)
    throw new Error(`swarmready ${command} exited ${outcome.status} without JSON`);
  const { rows, invalid, failure } = found;
  const inContract = outcome.status === 0 || (outcome.status === 1 && failure !== undefined);
  const answered = inContract && !invalid;
  const exited = `swarmready ${command} exited ${outcome.status}`;
  if (rows === undefined) throw new Error(failure ?? exited);
  const cause = failure ?? (invalid ? `${exited} with an invalid row` : exited);
  if (!answered) return { rows, failure: cause, unanswered: true };
  const ownership = ownershipFailure(
    status,
    rows.some((row) => row.ownership === "unknown"),
  );
  return { rows, failure: failure ?? ownership };
}
