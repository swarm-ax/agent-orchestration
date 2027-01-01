import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { git, isSha, redact } from "./git-ops.ts";
import type { CommitStatus } from "./github.ts";
import { counters } from "./review-counters.ts";

const CONTEXT = "ao/review-gate";
const FORMAT =
  /^v1 pr=#([1-9]\d*) mode=(review|release) risk=([lmh]) rounds=(0|[1-9]\d*) xfam=([01]) base=([a-f0-9]{12})$/u;

type Gate = { pr: number; mode: string; risk: string; rounds: number; xfam: number; base: string };
export function parseReviewGateStatus(status: unknown): Gate | null {
  if (status === null || typeof status !== "object") return null;
  const { context, state, description } = status as Partial<CommitStatus>;
  if (context !== CONTEXT || state !== "success" || typeof description !== "string") return null;
  const match = FORMAT.exec(description);
  if (!match || description.length > 140) return null;
  const [, pr, mode = "", risk = "", rounds, xfam, base = ""] = match;
  if (!Number.isSafeInteger(Number(pr)) || !Number.isSafeInteger(Number(rounds))) return null;
  if (mode === "release" && (risk !== "l" || rounds !== "0" || xfam !== "0")) return null;
  return { pr: Number(pr), mode, risk, rounds: Number(rounds), xfam: Number(xfam), base };
}

export type GateOptions = Partial<
  Record<"risk" | "ref" | "plan-ref" | "repo-dir" | "repo-name", string>
> & {
  "mechanical-release"?: boolean;
};
type Pull = { number: number; baseSha: string; headSha: string; baseRef: string };
/** `land-check` can queue a long time for the review ledger lock; every other command cannot. */
export function spawnLimits(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { timeout: number; env: NodeJS.ProcessEnv } {
  if (args[0] !== "land-check") return { timeout: 120_000, env };
  // The lock wait ends first, so orch can say that the ledger was busy.
  const wait = env["AO_REVIEWS_LOCK_TIMEOUT_MS"] ?? "";
  return {
    timeout: 900_000,
    env: { ...env, AO_REVIEWS_LOCK_TIMEOUT_MS: wait === "" ? "780000" : wait },
  };
}

function execute(bin: string, args: string[], cwd: string) {
  const result = spawnSync(bin, args, { cwd, encoding: "utf8", ...spawnLimits(args) });
  if (
    args[0] === "land-check" &&
    (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
  )
    throw new Error(
      "orch unavailable; action: install the agent-orchestration skill or set AO_ORCH_BIN to the installed executable",
    );
  if (
    args[0] === "land-check" &&
    (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
  )
    throw result.error as Error;
  if (result.status !== 0 || result.error !== undefined || result.signal !== null) {
    const message = [result.stdout, result.stderr, result.error?.message]
      .filter(Boolean)
      .join("\n");
    throw new Error(redact(message.trim() || `action: retry ${bin} ${args[0]}`));
  }
  return args[0] === "land-check" ? `${result.stdout}\n${result.stderr}` : result.stdout;
}

function releaseFilesOnly(dir: string, { headSha, baseSha }: Pull) {
  // Release automation may be running from main, not the generated release commit.
  const range = `${baseSha}...${headSha}`;
  // Keep a status field first so git() cannot trim leading spaces off the first path.
  const files = git(dir, ["diff", "--no-renames", "--name-status", "-z", range])
    .split("\0")
    .filter((_, index) => index % 2 === 1);
  const allowed =
    /^(?:changes\/[^/]+\.md|\.claude-plugin\/plugin\.json|tools\/suite-weights\.json|skills\/agent-orchestration\/(?:SKILL\.md|references\/changelog(?:-archive-[\d.]+)?\.md))$/u;
  return files.length > 0 && files.every((path) => allowed.test(path));
}

function checkRelease(dir: string, pull: Pull, run: typeof execute) {
  const { headSha, baseSha } = pull;
  if (!releaseFilesOnly(dir, pull))
    throw new Error("action: remove non-release changes or enqueue without --mechanical-release");
  const temp = mkdtempSync(join(tmpdir(), "ao-release-"));
  const checkout = join(temp, "head");
  try {
    git(dir, ["worktree", "add", "--detach", checkout, headSha]);
    try {
      const output = run(
        "python3",
        [
          "-I",
          "tools/repo.py",
          "check-pr",
          "--root",
          checkout,
          "--base",
          baseSha,
          "--body-file",
          "/dev/null",
        ],
        dir,
      );
      if (!output.trimEnd().endsWith("ok: mechanical release matches the pending fragments"))
        throw new Error(
          "action: regenerate the mechanical release with python3 tools/repo.py release",
        );
    } finally {
      git(dir, ["worktree", "remove", "--force", checkout]);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function reviewBase(dir: string, pull: Pull, run: typeof execute) {
  try {
    const base = run(
      "git",
      ["--no-replace-objects", "merge-base", "--all", pull.baseSha, pull.headSha],
      dir,
    ).trim();
    if (isSha(base)) return base;
  } catch {
    // Missing commits and ambiguous ranges both require refreshing the local history.
  }
  throw new Error(
    `no unique merge base; action: git fetch origin ${pull.baseSha} refs/pull/${pull.number}/head and retry enqueue with full history`,
  );
}

export function reviewGateProblem(
  repo: string,
  pull: Pull,
  statuses: readonly Record<string, unknown>[],
): string | undefined {
  // REST returns newest first. A later failure supersedes any earlier success.
  const latest = statuses.find((row) => row["context"] === CONTEXT);
  if (!latest) return `missing ${CONTEXT} status`;
  const gate = parseReviewGateStatus(latest);
  if (!gate) return `invalid or unsuccessful ${CONTEXT} status`;
  if (gate.pr !== pull.number) return `${CONTEXT} belongs to #${gate.pr}`;
  let base;
  try {
    base = reviewBase(repo, pull, execute);
  } catch {
    return `${CONTEXT} has no unique merge base`;
  }
  if (gate.mode === "release")
    return releaseFilesOnly(repo, { ...pull, baseSha: base })
      ? undefined
      : `${CONTEXT} requires release files only`;
  return gate.base === base.slice(0, 12) ? undefined : `${CONTEXT} merge base changed`;
}

// Plan binding requires an executable adapter, not --forge-state. Expose only the
// authenticated REST range already read by enqueue, never a queue or merge operation.
const ADAPTER = `#!/usr/bin/env python3
import json, pathlib, sys
request = json.load(sys.stdin)
state = json.loads(pathlib.Path(__file__).with_name("range.json").read_text())
if request != {"operation": "read", "target": state["target"]}:
    sys.exit(1)
print(json.dumps(state))
`;

function landCheck(
  dir: string,
  target: string,
  pull: Pull,
  options: GateOptions,
  args: string[],
  run: typeof execute,
) {
  const bin =
    process.env["AO_ORCH_BIN"] ??
    join(homedir(), ".agents/skills/agent-orchestration/scripts/orch");
  if (!isAbsolute(bin))
    throw new Error("action: set AO_ORCH_BIN to the absolute installed orch path");
  const plan = options["plan-ref"];
  if (plan === undefined) return run(bin, args, dir);
  const ref = options.ref?.toLowerCase();
  if (ref !== undefined && ref !== target && ref !== `https://${target.replace("#", "/pull/")}`)
    throw new Error("action: omit --ref when using --plan-ref or use the canonical PR target");
  const temp = mkdtempSync(join(tmpdir(), "ao-plan-"));
  try {
    const adapter = join(temp, "read-range");
    const state = {
      repo: target.split("#")[0],
      target,
      base: pull.baseSha,
      base_ref: pull.baseRef,
      head: pull.headSha,
      merge_queue: true,
    };
    writeFileSync(join(temp, "range.json"), JSON.stringify(state));
    writeFileSync(adapter, ADAPTER, { mode: 0o700 });
    return run(
      bin,
      [
        ...args,
        "--plan-ref",
        plan,
        "--target",
        target,
        "--adapter",
        adapter,
        "--write-receipt",
        join(temp, "receipt.json"),
      ],
      dir,
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function retryArgs({ number, headSha }: Pull, options: GateOptions): string {
  const flags = (["risk", "ref", "plan-ref", "repo-dir", "repo-name"] as const).flatMap((name) => {
    const value = options[name];
    if (value === undefined) return [];
    const plain = /^[\w./:-]+$/u.test(value);
    return [`--${name}`, plain ? value : `'${value.replaceAll("'", `'\\''`)}'`];
  });
  return [number, "--head", headSha, ...flags].join(" ");
}

export function reviewGate(
  repo: string,
  pull: Pull,
  options: GateOptions,
  run = execute,
): CommitStatus {
  const { number, baseSha, headSha } = pull;
  const dir = resolve(options["repo-dir"] ?? ".");
  const release = options["mechanical-release"] === true;
  if (
    release &&
    [options.ref, options.risk, options["plan-ref"], options["repo-name"]].some(
      (value) => value !== undefined,
    )
  )
    throw new Error(
      "action: remove --risk, --ref, --plan-ref and --repo-name when using --mechanical-release",
    );
  const risk = release ? "low" : (options.risk ?? "medium");
  if (!["low", "medium", "high"].includes(risk))
    throw new Error("action: use --risk low|medium|high");
  if (!isSha(baseSha)) throw new Error("missing base SHA; action: retry enqueue");
  const base = release ? baseSha : reviewBase(dir, pull, run);
  const target = `github.com/${repo.toLowerCase()}#${number}`;
  let output = "";
  if (release) checkRelease(dir, pull, run);
  else {
    const repoName = options["repo-name"] ?? repo.split("/")[1];
    if (repoName === undefined || repoName.trim() === "")
      throw new Error("action: pass the canonical name with --repo-name");
    const ref = options.ref ?? `https://github.com/${repo}/pull/${number}`;
    const args = [
      "land-check",
      "--base",
      base,
      "--head",
      headSha,
      "--risk",
      risk,
      "--ref",
      ref,
      "--repo-name",
      repoName,
      "--repo",
      dir,
    ];
    try {
      output = landCheck(dir, target, pull, options, args, run);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ETIMEDOUT") throw error;
      throw new Error(
        `land-check did not finish in time: the review ledger is busy; action: retry node engine/tooling/land-queue/cli.ts enqueue ${retryArgs(pull, options)}`,
        { cause: error },
      );
    }
  }
  const { rounds, xfam } = counters(output, dir, target);
  const mode = release ? "release" : "review";
  const description = `v1 pr=#${number} mode=${mode} risk=${risk[0]} rounds=${rounds} xfam=${xfam} base=${base.slice(0, 12)}`;
  const status = { context: CONTEXT, state: "success", description };
  if (!parseReviewGateStatus(status))
    throw new Error("invalid review status; action: verify PR and base SHA");
  return status;
}
