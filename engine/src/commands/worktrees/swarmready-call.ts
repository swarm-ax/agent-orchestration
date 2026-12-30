/** One `swarmready worktree` call and the shapes it answers with. */
import type { Exec } from "../../core/git-exec.ts";
import { spawnTextExec } from "../../core/git-text.ts";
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
  /** Only a test passes these. */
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
};
export type Run = {
  request: RetireRequest;
  env: NodeJS.ProcessEnv;
  binary: string;
  root: string;
  darwin: boolean;
  common: string[];
  userConfig: string;
  /** A registration has a non-UTF-8 name: from git, or from any row before filtering. */
  nonUtf8: boolean;
};
export type Answer = {
  rows: SwarmreadyRow[];
  failure?: string | undefined;
  /** A retire call did not answer, so some rows are `indeterminate`. */
  unanswered?: boolean;
};

type Envelope = {
  data?: unknown;
  error?: { message?: unknown; nextAction?: unknown } | null;
};

function isRow(row: unknown): row is SwarmreadyRow {
  if (typeof row !== "object" || row === null) return false;
  const { verdict, reason } = row as Record<string, unknown>;
  return typeof verdict === "string" && typeof reason === "string";
}

/** The rows and the error of one `--json` answer; `undefined` when it is not JSON. */
function answerOf(
  stdout: Uint8Array,
): { rows: SwarmreadyRow[] | undefined; failure: string | undefined } | undefined {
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
  return { rows: Array.isArray(data) && data.every(isRow) ? data : undefined, failure };
}

/** One `swarmready worktree` call. Exit 1 still answers with rows; anything else throws. */
export function call(run: Run, command: "retire" | "inventory", args: string[]): Answer {
  const exec = run.request.exec ?? spawnTextExec;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(run.env)) if (value !== undefined) env[key] = value;
  const user = command === "retire" ? ["--user-config", run.userConfig] : [];
  const outcome = exec({
    file: run.binary,
    args: ["worktree", command, "--repo-dir", run.root, ...run.common, ...user, ...args, "--json"],
    cwd: run.root,
    env,
    timeoutMs: run.request.timeoutMs ?? (run.request.mode === "auto" ? 120_000 : 600_000),
    input: new Uint8Array(0),
  });
  if (outcome.kind === "timeout") throw new Error(`swarmready ${command} timed out`);
  if (outcome.kind === "error") throw new Error(outcome.message);
  const found = answerOf(outcome.stdout);
  if (found === undefined)
    throw new Error(`swarmready ${command} exited ${outcome.status} without JSON`);
  const { rows, failure } = found;
  const answered = outcome.status === 0 || (outcome.status === 1 && failure !== undefined);
  if (rows === undefined || !answered)
    throw new Error(failure ?? `swarmready ${command} exited ${outcome.status}`);
  return { rows, failure };
}
