import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { GREEN, OOM, T0 } from "./coordinator-harness.process.test.ts";
import { sharedSteps, type Input } from "./coordinator.ts";
import { finalizeLiveCycle, planLiveCycle, type LiveDeps } from "./live.ts";
import {
  batchWriter,
  heldBatches,
  readWal,
  type ActiveWal,
  type Lane,
  type QueueWal,
} from "./state.ts";

export const DONE = { status: "completed", run_attempt: 1 };
type Job = typeof OOM;
type PullSnapshot = Awaited<ReturnType<LiveDeps["github"]["pull"]>>;
type Over = Partial<PullSnapshot> & { file?: string; text?: string };
type Dispatch = { batchId: string | undefined; inputs: Record<string, string> };
type Hook = "update" | "post-update";
type LiveFixture = Record<"repo" | "bare", string> & {
  deps: LiveDeps;
  pulls: PullSnapshot[];
  comments: { pr: number; key: string; body: string }[];
  /** Push publications of main, newest first; a failed one failed in its build. */
  publications: Awaited<ReturnType<ReturnType<LiveDeps["github"]["within"]>["latestPushRunsRest"]>>;
  dispatches: Dispatch[];
  runs: Map<number, { status: string; run_attempt: number; conclusion?: string }>;
  failures: Map<string, Error>;
  before: Map<string, () => void>;
  git: (...args: string[]) => string;
  open: (number: number, over?: Over) => PullSnapshot;
  edit: (number: number, change: Partial<PullSnapshot>) => void;
  labelled: () => number[];
  plan: (runId: number, over?: Partial<Input>) => ReturnType<typeof planLiveCycle>;
  finalize: (runId: number, results?: Input["results"], over?: Partial<Input>) => Promise<string>;
  planProbe: (runId: number, lane: Lane) => ReturnType<typeof planLiveCycle>;
  probe: (runId: number, lane?: Lane) => Promise<Input>;
  wal: () => QueueWal | null;
  active: (lane?: Lane) => ActiveWal;
  lanes: () => (Lane | undefined)[];
  store: (change: Partial<ActiveWal>, lane?: Lane) => void;
  refs: () => string[];
  tip: (ref?: string) => string;
  events: () => string[];
  forget: () => void;
  fail: (...found: Job[]) => void;
  hook: (name: Hook, body: string) => void;
  moveMain: (file?: string, text?: string) => string;
  advance: (ms: number) => number;
};
const inputOf = (command: Input["command"], runId: number): Input => ({
  command,
  runId,
  runAttempt: 1,
  lane: 0,
  batchId: `b${runId}`,
  prNumbers: [],
  bisectDepth: 0,
  candidateSha: "",
  expectedBaseSha: "",
  expectedProbeTree: "",
  results: GREEN,
});

export function liveFixture(t: TestContext): LiveFixture {
  const root = mkdtempSync(join(tmpdir(), "land-live-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const role of ["AUTHOR", "COMMITTER"])
    Object.assign(env, { [`GIT_${role}_NAME`]: "t", [`GIT_${role}_EMAIL`]: "t@example.test" });
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", env }).trim();
  const [bare, author, repo] = ["remote.git", "author", "queue"].map((name) => join(root, name));
  assert.ok(bare !== undefined && author !== undefined && repo !== undefined);
  run(root, "init", "-q", "--bare", "-b", "main", bare);
  run(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  run(root, "clone", "-q", bare, author);
  const commit = (branch: string, from: string, file: string, text = `${file}\n`) => {
    run(author, "fetch", "-q", "origin");
    run(author, "checkout", "-q", "-B", branch, ...(from === "" ? [] : [`origin/${from}`]));
    mkdirSync(dirname(join(author, file)), { recursive: true });
    writeFileSync(join(author, file), text);
    run(author, "add", file);
    run(author, "-c", "commit.gpgsign=false", "commit", "-qm", `${file} ${branch}`);
    run(author, "push", "-qf", "origin", branch);
    return run(author, "rev-parse", "HEAD");
  };
  commit("main", "", "base");
  run(root, "clone", "-q", bare, repo);

  const journal = join(root, "journal");
  writeFileSync(journal, "");
  const note = (line: string) => appendFileSync(journal, `${line}\n`);
  const hook = (name: Hook | "post-receive", body: string) => {
    writeFileSync(join(bare, "hooks", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const zero = "0".repeat(40);
  hook(
    "post-receive",
    `while read old new ref; do
      [ "$new" = ${zero} ] && verb=delete || verb=push
      echo "git $verb $ref" >> '${journal}'
    done`,
  );

  const pulls: PullSnapshot[] = [];
  const find = (number: number) => {
    const pull = pulls.find((item) => item.number === number);
    assert.ok(pull, `no pull ${number}`);
    return pull;
  };
  const edit = (number: number, change: Partial<PullSnapshot>) => {
    pulls[pulls.indexOf(find(number))] = { ...find(number), ...change };
  };
  const settle = () => {
    for (const { number, state, baseRef, headSha } of pulls) {
      if (state !== "OPEN" || baseRef !== "main") continue;
      const merged = run(bare, "rev-list", "main").split("\n").includes(headSha);
      if (merged) edit(number, { state: "MERGED" });
    }
  };
  const failures = new Map<string, Error>();
  const before = new Map<string, () => void>();
  const act = (name: string, detail = "") => {
    before.get(name)?.();
    if (detail !== "") note(detail);
    const error = failures.get(name);
    if (error) throw error;
  };
  const attempt = (work: () => void) =>
    new Promise<void>((resolve) => {
      work();
      resolve();
    });
  const comments: LiveFixture["comments"] = [];
  const publications: LiveFixture["publications"] = [];
  const dispatches: Dispatch[] = [];
  const runs: LiveFixture["runs"] = new Map();
  let clock = T0;
  let jobs: Job[] = [];
  const held = () => heldBatches(readWal(repo, "origin").wal);
  const statusBy = (who: string) => (sha: string, status: { state: string; context: string }) => {
    assert.ok(held().some(({ wal }) => wal.candidateSha === sha));
    return attempt(() => act("postStatus", `status ${status.context}=${status.state} by ${who}`));
  };
  const deps: LiveDeps = {
    repo,
    now: () => clock,
    steps: sharedSteps,
    runUrl: "https://github.test/run",
    workflowSha: run(bare, "rev-parse", "main"),
    clean: (text) => text.replaceAll("app-secret", "***"),
    sleep: () => Promise.resolve(act("sleep")),
    actions: {
      run: (id) => Promise.resolve(runs.get(id)),
      badJobs: () => Promise.resolve(jobs),
    },
    actionsStatus: { postStatus: statusBy("actions") },
    github: {
      statusesRest: () => Promise.resolve([]),
      within: () => ({
        latestPushRunsRest: (_file, page) => Promise.resolve(page === 1 ? publications : []),
        runJobsRest: () =>
          Promise.resolve([
            {
              id: 1,
              name: "build / build (linux-x64)",
              status: "completed",
              conclusion: "failure",
              startedAt: null,
              completedAt: null,
            },
          ]),
      }),
      checkRunsRest: () =>
        Promise.resolve(
          ["validate", "typescript", "Native engine (ubuntu-22.04)"].map((name, index) => ({
            id: index + 1,
            name,
            status: "completed",
            conclusion: "success",
            completedAt: null,
            htmlUrl: null,
          })),
        ),
      openPulls: () => {
        act("openPulls");
        settle();
        return Promise.resolve(structuredClone(pulls.filter((pull) => pull.state === "OPEN")));
      },
      pull: (number) => {
        settle();
        return Promise.resolve(structuredClone(find(number)));
      },
      findDispatchedRun: () => Promise.resolve([...runs.keys()][0]),
      cancelRun: async (id) => {
        await attempt(() => act("cancel", `cancel ${id}`));
        return "cancelled" as const;
      },
      rerunFailedJobs: (id) => attempt(() => act("rerun", `rerun ${id}`)),
      retarget: (number, base) =>
        attempt(() => {
          act(`retarget ${number}`, `retarget #${number} ${base}`);
          edit(number, { baseRef: base });
        }),
      removeLabel: (number, label) =>
        attempt(() => {
          act("removeLabel", `unlabel #${number} ${label}`);
          edit(number, { labels: find(number).labels.filter((name) => name !== label) });
        }),
      commentFailure: (number, key, body) => {
        act("comment", `comment #${number}`);
        if (comments.some((item) => item.pr === number && item.key === key))
          return Promise.resolve(false);
        comments.push({ pr: number, key, body });
        return Promise.resolve(true);
      },
      postStatus: statusBy("app"),
      releasePublished: () => Promise.reject(new Error("no publication was configured")),
      dispatchWorkflow: (file, ref, match, inputs) => {
        act("dispatch", `dispatch ${file} ${ref}`);
        dispatches.push({ batchId: match.batchId, inputs: inputs as Record<string, string> });
        return Promise.resolve(undefined);
      },
    },
  };
  const batchOn = (lane?: Lane) => {
    const found = held().find(({ own }) => lane === undefined || own.lane === lane);
    assert.ok(found, `no active batch on lane ${lane}`);
    return found;
  };
  const probeInput = (runId: number, lane: Lane) => {
    const { batchId = "", inputs = {} } =
      dispatches.findLast((sent) => sent.inputs["lane"] === String(lane)) ?? {};
    return {
      ...inputOf("plan", runId),
      lane,
      batchId,
      prNumbers: String(inputs["pr_numbers"]).split(",").map(Number),
      bisectDepth: Number(inputs["bisect_depth"]),
      expectedBaseSha: String(inputs["base_sha"]),
      expectedProbeTree: String(inputs["probe_tree"]),
    };
  };
  return {
    repo,
    bare,
    deps,
    pulls,
    comments,
    publications,
    dispatches,
    runs,
    failures,
    before,
    git: (...args) => run(bare, ...args),
    edit,
    hook,
    open: (number, { file = `f${number}`, text = `${number}\n`, ...over } = {}) => {
      const baseRef = over.baseRef ?? "main";
      const headRef = `b${number}`;
      const headSha = commit(headRef, baseRef, file, text);
      const pull: PullSnapshot = {
        number,
        title: `PR ${number}`,
        body: `<!-- ao-land-head: ${headSha} -->`,
        state: "OPEN",
        isDraft: false,
        isFork: false,
        headSha,
        headRef,
        baseRef,
        labels: ["land"],
        unresolvedThreadCount: 0,
        requeueCount: 0,
        queuedAt: T0 + number,
        ...over,
      };
      pulls.push(pull);
      return pull;
    },
    labelled: () => pulls.filter((p) => p.labels.length > 0).map((p) => p.number),
    plan: (runId, over = {}) => planLiveCycle(deps, { ...inputOf("plan", runId), ...over }),
    finalize: async (runId, results = GREEN, over = {}) => {
      const batches = held().map(({ wal }) => wal);
      const batch = batches.find((wal) => wal.validationRunId === runId) ?? batches[0];
      const candidateSha = String(batch?.candidateSha);
      const input = { ...inputOf("finalize", runId), candidateSha, results, ...over };
      return (await finalizeLiveCycle(deps, input)).join("\n");
    },
    planProbe: (runId, lane) => planLiveCycle(deps, probeInput(runId, lane)),
    probe: async (runId, lane = 0) => {
      const input = probeInput(runId, lane);
      const { outputs, lines } = await planLiveCycle(deps, input);
      assert.equal(outputs["has_batch"], "true", lines.join("\n"));
      return input;
    },
    wal: () => readWal(repo, "origin").wal,
    active: (lane) => batchOn(lane).wal,
    lanes: () => held().map(({ own }) => own.lane),
    store: (change, lane) => {
      const { refSha } = readWal(repo, "origin");
      const { wal, own } = batchOn(lane);
      batchWriter(repo, "origin", own)({ ...wal, ...change }, refSha);
    },
    refs: () => run(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n"),
    tip: (ref = "main") => run(bare, "rev-parse", ref),
    events: () => readFileSync(journal, "utf8").split("\n").filter(Boolean),
    forget: () => writeFileSync(journal, ""),
    fail: (...found) => (jobs = found),
    moveMain: (file = "outside", text) => commit("main", "main", file, text),
    advance: (ms) => (clock += ms),
  };
}
