import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { Job, Results } from "./actions.ts";
import { finalizeShadowCycle, planShadowCycle, type Deps, type Input } from "./coordinator.ts";
import { readWal, writeWalCas, type ActiveWal, type QueueWal } from "./state.ts";
import type { PullSnapshot } from "./types.ts";

export const T0 = Date.parse("2026-12-28T12:00:00Z");
export const GREEN = {
  validate: "success",
  "typescript-unit": "success",
  typescript: "success",
  "native-engine": "success",
} as const;
export const RED = { ...GREEN, typescript: "failure" } as const;
export const job = (over: Partial<Job> = {}): Job => ({
  name: "typescript / ts-bridge",
  html_url: "https://github.test/job/1",
  conclusion: "failure",
  steps: [{ name: "Tests", conclusion: "failure" }],
  notes: ["Process completed with exit code 1."],
  annotationsUnavailable: false,
  ...over,
});
export const OOM = job({ notes: ["Process completed with exit code 137."] });

type Runs = Map<number, { status: string; run_attempt: number }>;
type Fixture = Record<"repo" | "bare", string> & {
  pulls: PullSnapshot[];
  effects: string[];
  runs: Runs;
  run: (cwd: string, ...args: string[]) => string;
  open: (number: number, over?: Partial<PullSnapshot> & { file?: string }) => PullSnapshot;
  plan: (
    runId: number,
    prNumbers?: number[],
    bisectDepth?: number,
    over?: Partial<Input>,
  ) => ReturnType<typeof planShadowCycle>;
  finalize: (runId: number, results: Results, over?: Partial<Input>) => Promise<string[]>;
  wal: () => QueueWal | null;
  active: () => ActiveWal;
  store: (change: Partial<ActiveWal>) => void;
  numbers: () => number[] | undefined;
  branches: () => string;
  tipOf: (branch: string) => string;
  setBranch: (branch: string, sha: string) => string;
  advance: (ms: number) => number;
  fail: (...found: Job[]) => void;
  rejectRerun: (error: Error) => void;
  moveMain: (file?: string) => string;
  beforePush: (action: string) => void;
};
const inputOf = (command: Input["command"], runId: number): Input => ({
  command,
  runId,
  runAttempt: 1,
  lane: 0,
  batchId: `s${runId}`,
  prNumbers: [],
  bisectDepth: 0,
  candidateSha: "",
  expectedBaseSha: "",
  expectedProbeTree: "",
  results: GREEN,
});
export function fixture(t: TestContext): Fixture {
  const root = mkdtempSync(join(tmpdir(), "land-coordinator-"));
  const env = { ...process.env };
  for (const role of ["AUTHOR", "COMMITTER"])
    Object.assign(env, { [`GIT_${role}_NAME`]: "t", [`GIT_${role}_EMAIL`]: "t@example.test" });
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", env }).trim();
  const bare = join(root, "remote.git");
  run(root, "init", "-q", "--bare", "-b", "main", bare);
  run(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  const author = join(root, "author");
  run(root, "clone", "-q", bare, author);
  const commit = (branch: string, from: string, file: string, text = `${file}\n`) => {
    run(author, "checkout", "-q", "-B", branch, ...(from === "" ? [] : [from]));
    writeFileSync(join(author, file), text);
    run(author, "add", file);
    run(author, "-c", "commit.gpgsign=false", "commit", "-qm", file);
    run(author, "push", "-q", "origin", branch);
    return run(author, "rev-parse", "HEAD");
  };
  let main = commit("main", "", "base");
  const repo = join(root, "queue");
  run(root, "clone", "-q", bare, repo);
  const pulls: PullSnapshot[] = [];
  const intact = new Map<string, string>();
  const open = (number: number, over: Partial<PullSnapshot> & { file?: string } = {}) => {
    const { file = `f${number}`, ...rest } = over;
    const baseRef = over.baseRef ?? "main";
    const headSha = commit(`b${number}`, baseRef, file, `${number}\n`);
    const pull: PullSnapshot = {
      number,
      title: `PR ${number}`,
      body: `<!-- ao-land-head: ${headSha} -->`,
      state: "OPEN",
      isDraft: false,
      isFork: false,
      headSha,
      headRef: `b${number}`,
      baseRef,
      labels: ["land"],
      unresolvedThreadCount: 0,
      requeueCount: 0,
      queuedAt: T0 + number,
      ...rest,
    };
    pulls.push(pull);
    intact.set(`b${number}`, headSha);
    return pull;
  };
  const effects: string[] = [];
  let clock = T0;
  let jobs: Job[] = [];
  let rerunError: Error | undefined;
  const runs: Runs = new Map();
  const allowed: Deps["github"] = {
    openPulls: () => Promise.resolve(structuredClone(pulls)),
    findDispatchedRun: () => Promise.resolve([...runs.keys()][0]),
    cancelRun: (id) => assert.fail(`shadow mode cancelled run ${id}`),
    dispatchWorkflow: (_file, _ref, { batchId }) => {
      effects.push(`dispatch ${batchId}`);
      return Promise.resolve(undefined);
    },
    rerunFailedJobs: (id) => {
      effects.push(`rerun ${id}`);
      return rerunError ? Promise.reject(rerunError) : Promise.resolve();
    },
  };
  const github = new Proxy(allowed, {
    get(target, name, receiver): unknown {
      assert.ok(name in target, `shadow mode called github.${String(name)}`);
      return Reflect.get(target, name, receiver);
    },
  });
  const actions: Deps["actions"] = {
    run: (id) => Promise.resolve(runs.get(id)),
    badJobs: () => Promise.resolve(jobs),
  };
  const deps: Deps = { repo, github, actions, now: () => clock };
  const refsOf = (pattern: string) => run(bare, "for-each-ref", "--format=%(refname)", pattern);
  const plan = (
    runId: number,
    prNumbers: number[] = [],
    bisectDepth = 0,
    over: Partial<Input> = {},
  ) => planShadowCycle(deps, { ...inputOf("plan", runId), prNumbers, bisectDepth, ...over });
  const finalize = (runId: number, results: Results, over: Partial<Input> = {}) => {
    const { wal } = readWal(repo, "origin");
    const candidateSha = String(wal?.version === 1 && wal.candidateSha);
    const input = inputOf("finalize", runId);
    return finalizeShadowCycle(deps, { ...input, candidateSha, results, ...over });
  };
  t.after(() => {
    const tip = run(bare, "rev-parse", "main");
    const heads = [...intact.keys()].map((name) => [name, run(bare, "rev-parse", name)] as const);
    const refs = run(bare, "for-each-ref", "--format=%(refname)").split("\n");
    rmSync(root, { recursive: true, force: true });
    assert.equal(tip, main, "shadow mode moved main");
    assert.deepEqual(new Map(heads), intact, "shadow mode moved a pull request branch");
    const known = /^refs\/(?:heads\/(?:main|b\d+|land\/[\w-]+)|ao-queue\/state)$/u;
    assert.deepEqual(
      refs.filter((ref) => !known.test(ref)),
      [],
    );
  });
  return {
    repo,
    pulls,
    open,
    plan,
    finalize,
    runs,
    effects,
    run,
    bare,
    wal: () => readWal(repo, "origin").wal,
    active: () => {
      const { wal } = readWal(repo, "origin");
      assert.ok(wal?.version === 1 && wal.batchId !== null);
      return wal;
    },
    store: (change: Partial<ActiveWal>) => {
      const { wal, refSha } = readWal(repo, "origin");
      assert.ok(wal?.version === 1 && wal.batchId !== null);
      writeWalCas(repo, "origin", { ...wal, ...change }, refSha);
    },
    numbers: () => {
      const { wal } = readWal(repo, "origin");
      return wal?.version === 1 ? wal.pulls.map((pull) => pull.number) : undefined;
    },
    branches: () => refsOf("refs/heads/land"),
    tipOf: (branch: string) => run(bare, "rev-parse", branch),
    setBranch: (branch: string, sha: string) =>
      run(bare, "update-ref", `refs/heads/${branch}`, sha),
    advance: (ms: number) => (clock += ms),
    fail: (...found: Job[]) => (jobs = found),
    rejectRerun: (error: Error) => (rerunError = error),
    moveMain: (file = "outside") => (main = commit("main", "main", file)),
    beforePush: (action: string) => {
      const script = join(root, "receive-pack");
      writeFileSync(script, `#!/bin/sh\n${action}\nexec git-receive-pack "$@"\n`, { mode: 0o755 });
      run(repo, "config", "remote.origin.receivepack", script);
    },
  };
}
