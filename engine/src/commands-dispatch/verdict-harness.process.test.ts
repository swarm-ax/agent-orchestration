import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { holdLockDb } from "../commands/shared/lock-db.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";

// The sandbox, rows and runner the verdict's process tests share: the engine against `orch.py`.
export const pause = (milliseconds: number): void =>
  void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

export const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
export const NOW = "2026-03-02T12:00:00+00:00";
export const ref = "github.com/o/r#12";
const rung = "claude:claude-opus-5-5@high";
export const identity = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/o/r" },
};

export type Fields = Record<string, unknown>;
export const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  run_id: "sel-1",
  role: "reviewer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 2.0, measured_cost: [1, 2.5] } },
  provisional: false,
  ref_identity: identity,
  task_shape: "x",
  quota_reason_mask: 0,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "0".repeat(32),
  ...over,
});
const KEY = pythonRegex(String.raw`"idempotency_key":"[0-9a-f]{32}"`, "gu");
export const lines = (...rows: Fields[]): string =>
  rows.map((row) => JSON.stringify(row) + "\n").join("");
export const round = (over: Fields = {}): Fields => ({
  event: "review-round",
  ts: "2026-03-01T11:00:00+00:00",
  repo: "r",
  ref,
  run_id: "run-0",
  ref_identity: identity,
  ...over,
});
/** `count` finished reviewer rounds of the pull request, as rows the engine models. */
export const rounds = (count: number): Fields[] =>
  Array.from({ length: count }, (_, at) =>
    round({ ref: cleanRef(ref), run_id: `run-${at}0`, round: at + 1, outcome: "findings" }),
  );
/** A plan of repository o/r with one row, and a pause under `key`. */
export const paused = (key: string, cell = "#1"): Record<string, string> => ({
  "plans/p.md": `# P

## Current state
<!-- orch:paused ${JSON.stringify({ [key]: "wait" })} -->

[repository](https://github.com/o/r)

### Items

| ID | PR/issue | State | Needs owner |
| --- | --- | --- | --- |
| A | ${cell} | pendiente | no |
`,
});
export const assets = `version: 1
preferences:
  pay_per_use: never
  approved_emergency: [codex:*]
providers:
  - id: claude
    models: [claude-opus-5-5]
`;
export const flags = (over: Record<string, string | null> = {}): string[] =>
  Object.entries<string | null>({
    "--ref": ref,
    "--selection": "sel-1",
    "--now": NOW,
    "--worker-run": "run-1",
    "--provider": "claude",
    "--model": "claude-opus-5-5",
    "--effort": "high",
    "--service-tier": "default",
    ...over,
  }).flatMap(([name, value]) => (value === null ? [] : [name, value]));

export type Checkout = {
  work: string;
  /** Runs Git in the checkout and returns its output. */
  git: (...args: string[]) => string;
  /** Writes a file of the checkout and commits it. */
  commit: (file: string, text: string) => void;
};

/** A pull request: `base` on the default branch Python finds without asking the remote, `head` on
 * top of it. */
export function pull({ commit, git }: Checkout, policy?: string): { base: string; head: string } {
  if (policy !== undefined) commit("AGENTS.md", policy);
  commit("note.txt", "x");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const base = git("rev-parse", "HEAD");
  commit("note.txt", "y");
  return { base, head: git("rev-parse", "HEAD") };
}

/** The commits `pull` makes, which fixed dates and authors make the same in every sandbox. */
export function shasOf(built: (repo: Checkout) => { base: string; head: string } = pull): {
  base: string;
  head: string;
} {
  const folder = mkdtempSync("/tmp/dispatch-final-");
  const env = {
    PATH: process.env.PATH,
    HOME: folder,
    GIT_AUTHOR_DATE: NOW,
    GIT_COMMITTER_DATE: NOW,
  };
  const git = (...args: string[]): string => {
    const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    return spawnSync("git", ["-C", folder, ...author, ...args], {
      env,
      encoding: "utf8",
    }).stdout.trim();
  };
  git("init", "-q");
  const commit = (file: string, text: string): void => {
    writeFileSync(join(folder, file), text);
    git("add", file);
    git("commit", "-qm", "policy", "--allow-empty");
  };
  try {
    return built({ work: folder, git, commit });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** A permanent lock database as an earlier call leaves it, or one no SQLite can use. */
export function makeLock(path: string, junk = false): void {
  if (junk) writeFileSync(path, "not a database ".repeat(100), { mode: 0o600 });
  else holdLockDb(path).release();
}

export type Case = {
  name: string;
  args?: string[];
  ledger?: string;
  files?: Record<string, string>;
  remote?: string;
  defers?: boolean;
  /** Compare all files, normalizing only random row keys and the SQLite library version. */
  strictState?: boolean;
  /** Derived file that Python writes and the native path already omits. */
  oracleOnlyCache?: "selection" | "identity";
  /** orch.py, run on the same sandbox, does not pass the call either. */
  refused?: boolean;
  oracleOutput?: RegExp;
  oracleExitCode?: number;
  oracleStderr?: string;
  env?: Record<string, string>;
  /** The policy's `Repo-name` (`r`). */
  repoName?: string;
  /** Earlier `Repo-name`s, each committed before the current policy; `$HEAD` in the ledger is the
   * commit of the current one. */
  history?: string[];
  /** The directory of the checkout the call runs in. */
  cwd?: string;
  /** Shapes the checkout further, after the policy is written. */
  prepare?: (repo: Checkout) => void;
  /** Looks at the checkout after the engine's call. */
  after?: (repo: Checkout) => void;
  /** A further line of the repository policy. */
  policy?: string;
  /** Replaces the gate index at the first gate-lock attempt, or removes it with null. */
  atGateLock?: string | null;
  /** Runs Python first, so that the sandbox holds what it wrote. */
  before?: string[];
  /** A reviewer round with findings that orch.py itself records first. */
  recorded?: boolean;
  /** Replaces the ledger Python wrote. */
  rewrite?: string;
};

/** The checkout's Git, with fixed dates so that both sandboxes get the same commits. */
function checkout(work: string, env: NodeJS.ProcessEnv): Checkout {
  const fixed = { ...env, GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW };
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const git = (...args: string[]): string => {
    const run = spawnSync("git", ["-C", work, ...author, ...args], {
      env: fixed,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  const commit = (file: string, text: string): void => {
    mkdirSync(join(work, file, ".."), { recursive: true });
    writeFileSync(join(work, file), text);
    git("add", file);
    git("commit", "-qm", "policy", "--allow-empty");
  };
  return { work, git, commit };
}

export interface Sandbox {
  home: string;
  /** Where the call runs: the checkout or a directory of it. */
  cwd: string;
  repo: Checkout;
  work: string;
  env: NodeJS.ProcessEnv & { AGENT_ORCHESTRATION_ASSETS: string };
  python: (args: string[], atGateLock?: string | null) => SpawnSyncReturns<string>;
  review: () => void;
  state: () => Record<string, string>;
}

const gateLockOracle = `
import json, pathlib, sys
at_lock = json.loads(sys.argv.pop(1))
sys.argv.pop(0)
sys.path.insert(0, str(pathlib.Path(sys.argv[0]).parent))
import orch
lock = orch._sqlite_lock
def at_gate_lock(path, *args, **kwargs):
    suffix = ".gates.json.lock.sqlite"
    if str(path).endswith(suffix):
        orch._sqlite_lock = lock
        index = pathlib.Path(str(path).removesuffix(".lock.sqlite"))
        if at_lock is None:
            index.unlink()
        else:
            index.write_text(at_lock, encoding="utf-8")
    return lock(path, *args, **kwargs)
orch._sqlite_lock = at_gate_lock
sys.exit(orch.main())
`;

export function sandbox(spec: Case, base: string): Sandbox {
  const home = join(base, "home");
  const work = join(base, "work");
  const files = { "assets.yaml": assets, "ledger.jsonl": spec.ledger ?? lines(receipt()) };
  for (const [name, text] of Object.entries({ ...files, ...spec.files })) {
    mkdirSync(join(home, name, ".."), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  mkdirSync(work);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    AO_HOST_ID: "host",
    T3CODE_THREAD_ID: "t",
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
    ...spec.env,
  };
  const git = (...args: string[]) => assert.equal(spawnSync("git", args, { env }).status, 0);
  git("init", "-q", work);
  // A newly created pack directory is deliberately too recent for journaled object reads.
  rmdirSync(join(work, ".git/objects/pack"));
  git("-C", work, "remote", "add", "origin", spec.remote ?? "https://github.com/o/r.git");
  const policy = spec.policy === undefined ? "" : `- ${spec.policy}\n`;
  const text = (name: string): string => `## Orchestration\n\n- Repo-name: ${name}\n${policy}`;
  const current = spec.repoName ?? "r";
  const repo = checkout(work, env);
  writeFileSync(join(work, "AGENTS.md"), text(current));
  if (spec.history !== undefined) {
    for (const name of [...spec.history, current]) repo.commit("AGENTS.md", text(name));
    const ledger = join(home, "ledger.jsonl");
    const head = repo.git("rev-parse", "HEAD");
    writeFileSync(ledger, readFileSync(ledger, "utf8").replaceAll("$HEAD", head));
  }
  spec.prepare?.(repo);
  const cwd = join(work, spec.cwd ?? "");
  mkdirSync(cwd, { recursive: true });
  const python = (args: string[], atGateLock?: string | null) =>
    spawnSync(
      "python3",
      [
        ...(atGateLock === undefined ? [] : ["-c", gateLockOracle, JSON.stringify(atGateLock)]),
        orch,
        "dispatch-check",
        ...args,
      ],
      {
        cwd,
        encoding: "utf8",
        input: "",
        timeout: PROCESS_HANG_TIMEOUT_MS,
        env,
      },
    );
  const review = () => {
    const found = ["--result", "findings", "--finding-class", "other", "--now", NOW];
    const call = [orch, "review-round", "--ref", ref, "--run-id", "run-0", ...found];
    spawnSync("python3", call, { cwd: work, env, timeout: PROCESS_HANG_TIMEOUT_MS });
    assert.ok(readFileSync(join(home, "ledger.jsonl"), "utf8").includes('"event":"gate"'));
  };
  const strictState = spec.strictState === true;
  const contents = (path: string): string => {
    if (!path.endsWith(".sqlite"))
      return readFileSync(path, strictState ? "latin1" : "utf8").replaceAll(KEY, "K");
    if (!strictState) return "";
    // Bytes 96–99 record the last writer's SQLite library version.
    const bytes = readFileSync(path);
    if (bytes.length >= 100) bytes.fill(0, 96, 100);
    return bytes.toString("latin1");
  };
  const state = () =>
    Object.fromEntries(
      [home, work].flatMap((folder) =>
        readdirSync(folder, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .filter(
            (path) => strictState || (!path.includes("/.git/") && !path.endsWith("-cache.json")),
          )
          .sort()
          .map((path) => [relative(base, path), contents(path)]),
      ),
    );
  return { home, cwd, repo, work, env, python, review, state };
}

function runNative(engine: Sandbox, args: string[], atGateLock: Case["atGateLock"]) {
  let gateLockReached = false;
  const beforeGateLock =
    atGateLock === undefined
      ? undefined
      : () => {
          if (gateLockReached) return;
          gateLockReached = true;
          const path = join(engine.home, "ledger.jsonl.gates.json");
          if (atGateLock === null) rmSync(path);
          else writeFileSync(path, atGateLock);
        };
  const actual = guardDefer(["dispatch-check", ...args], () =>
    runDispatchCheck(
      args,
      {
        cwd: engine.cwd,
        assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: engine.work,
        env: engine.env,
      },
      beforeGateLock === undefined ? undefined : { beforeGateLock },
    ),
  );
  if (atGateLock !== undefined) assert.equal(gateLockReached, true);
  return actual;
}

export async function runCases(cases: readonly Case[]): Promise<void> {
  for (const spec of cases) {
    await test(`dispatch-check verdict: ${spec.name}`, () => {
      const base = realpathSync(mkdtempSync("/tmp/dispatch-verdict-"));
      try {
        const [engine, oracle] = ["a", "b"].map((name) => {
          mkdirSync(join(base, name));
          return sandbox(spec, join(base, name));
        });
        assert.ok(engine !== undefined && oracle !== undefined);
        for (const side of [engine, oracle]) {
          if (spec.before !== undefined) side.python(spec.before);
          if (spec.recorded === true) side.review();
          if (spec.rewrite !== undefined)
            writeFileSync(join(side.home, "ledger.jsonl"), spec.rewrite);
        }
        const before = engine.state();
        const args = spec.args ?? flags();
        const actual = runNative(engine, args, spec.atGateLock);
        spec.after?.(engine.repo);
        if (spec.defers === true) {
          assert.equal(actual.status, "defer", JSON.stringify(actual));
          assert.deepEqual(engine.state(), before, "a defer writes nothing");
          if (
            spec.refused === true ||
            spec.oracleOutput !== undefined ||
            spec.oracleExitCode !== undefined
          ) {
            const { stdout, status } = oracle.python(args);
            if (spec.oracleExitCode !== undefined) assert.equal(status, spec.oracleExitCode);
            if (spec.refused === true) assert.equal(stdout.includes("dispatch-check: ok"), false);
            if (spec.oracleOutput !== undefined) assert.match(stdout, spec.oracleOutput);
          }
          return;
        }
        const expected = oracle.python(args, spec.atGateLock);
        if (spec.oracleOutput !== undefined) assert.match(expected.stdout, spec.oracleOutput);
        if (spec.oracleExitCode !== undefined) assert.equal(expected.status, spec.oracleExitCode);
        assert.equal(
          actual.status,
          "handled",
          JSON.stringify({ actual, python: expected.stdout, exit: expected.status }),
        );
        const printed = expected.stdout.replaceAll(join(base, "b"), join(base, "a"));
        assert.equal(actual.stdout, printed, expected.stderr);
        assert.equal(actual.exitCode, expected.status);
        assert.equal(actual.stderr, expected.stderr);
        assert.equal(expected.stderr, spec.oracleStderr ?? "");
        const engineState = engine.state();
        const oracleState = oracle.state();
        if (spec.oracleOnlyCache !== undefined) {
          const cache = `home/ledger.jsonl.${spec.oracleOnlyCache}-cache.json`;
          assert.equal(Object.hasOwn(engineState, cache), false);
          assert.equal(Object.hasOwn(oracleState, cache), true);
          delete oracleState[cache];
        }
        assert.deepEqual(engineState, oracleState);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  }
}
