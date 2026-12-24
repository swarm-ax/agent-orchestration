import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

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

export type Case = {
  name: string;
  args?: string[];
  ledger?: string;
  files?: Record<string, string>;
  remote?: string;
  defers?: boolean;
  /** orch.py, run on the same sandbox, does not pass the call either. */
  refused?: boolean;
  env?: Record<string, string>;
  /** The policy's `Repo-name` (`r`). */
  repoName?: string;
  /** Earlier `Repo-name`s, each committed before the current policy; `$HEAD` in the ledger is the
   * commit of the current one. */
  history?: string[];
  /** A further line of the repository policy. */
  policy?: string;
  /** Runs Python first, so that the sandbox holds what it wrote. */
  before?: string[];
  /** A reviewer round with findings that orch.py itself records first. */
  recorded?: boolean;
  /** Replaces the ledger Python wrote. */
  rewrite?: string;
};

/** Commits each policy in turn, with fixed dates so that both sandboxes get the same commits. */
function commit(
  work: string,
  env: NodeJS.ProcessEnv,
  names: readonly string[],
  write: (name: string) => void,
): void {
  const fixed = { ...env, GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW };
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const run = (...args: string[]) =>
    spawnSync("git", ["-C", work, ...author, ...args], { env: fixed, encoding: "utf8" });
  for (const name of names) {
    write(name);
    assert.equal(run("add", "AGENTS.md").status, 0);
    assert.equal(run("commit", "-qm", "policy", "--allow-empty").status, 0);
  }
  const ledger = join(env.HOME ?? "", "ledger.jsonl");
  const head = run("rev-parse", "HEAD").stdout.trim();
  writeFileSync(ledger, readFileSync(ledger, "utf8").replaceAll("$HEAD", head));
}

export interface Sandbox {
  home: string;
  work: string;
  env: NodeJS.ProcessEnv & { AGENT_ORCHESTRATION_ASSETS: string };
  python: (args: string[]) => SpawnSyncReturns<string>;
  review: () => void;
  state: () => Record<string, string>;
}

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
    ...spec.env,
  };
  const git = (...args: string[]) => assert.equal(spawnSync("git", args, { env }).status, 0);
  git("init", "-q", work);
  git("-C", work, "remote", "add", "origin", spec.remote ?? "https://github.com/o/r.git");
  const policy = spec.policy === undefined ? "" : `- ${spec.policy}\n`;
  const write = (name: string): void =>
    writeFileSync(join(work, "AGENTS.md"), `## Orchestration\n\n- Repo-name: ${name}\n${policy}`);
  if (spec.history !== undefined) commit(work, env, [...spec.history, spec.repoName ?? "r"], write);
  else write(spec.repoName ?? "r");
  const python = (args: string[]) =>
    spawnSync("python3", [orch, "dispatch-check", ...args], {
      cwd: work,
      encoding: "utf8",
      input: "",
      timeout: 60_000,
      env,
    });
  const review = () => {
    const found = ["--result", "findings", "--finding-class", "other", "--now", NOW];
    const call = [orch, "review-round", "--ref", ref, "--run-id", "run-0", ...found];
    spawnSync("python3", call, { cwd: work, env, timeout: 60_000 });
    assert.ok(readFileSync(join(home, "ledger.jsonl"), "utf8").includes('"event":"gate"'));
  };
  /** Every file under the home and the checkout, without the writers' random keys and Python's
   * derived caches, which the engine neither reads nor writes. */
  const state = () =>
    Object.fromEntries(
      [home, work].flatMap((folder) =>
        readdirSync(folder, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name))
          .filter((path) => !path.includes("/.git/") && !path.endsWith("-cache.json"))
          .sort()
          .map((path) => [
            relative(base, path),
            path.endsWith(".sqlite") ? "" : readFileSync(path, "utf8").replaceAll(KEY, "K"),
          ]),
      ),
    );
  return { home, work, env, python, review, state };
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
        const actual = runDispatchCheck(args, {
          cwd: engine.work,
          assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: engine.work,
          env: engine.env,
        });
        if (spec.defers === true) {
          assert.equal(actual.status, "defer", JSON.stringify(actual));
          assert.deepEqual(engine.state(), before, "a defer writes nothing");
          if (spec.refused === true)
            assert.equal(oracle.python(args).stdout.includes("dispatch-check: ok"), false);
          return;
        }
        assert.equal(actual.status, "handled", JSON.stringify(actual));
        const expected = oracle.python(args);
        assert.equal(actual.stdout, expected.stdout, expected.stderr);
        assert.equal(actual.exitCode, expected.status);
        assert.equal(expected.stderr, "");
        assert.deepEqual(engine.state(), oracle.state());
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  }
}
