import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { repoOf, toplevel } from "../commands/ledger/log-repo.ts";
import { runDispatchCheck } from "./entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

const NOW = "2026-03-02T12:00:00+00:00";
const rung = "claude:claude-opus-5-5@high";
const scoped = "pass the same --ref and repository used for select";

type Fields = Record<string, unknown>;

const receipt = (over: Fields = {}): Fields => ({
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: "#5",
  run_id: "sel-1",
  role: "implementer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung,
  service_tier: "default",
  candidates: [rung],
  provider_instance: "claude",
  score_breakdown: { [rung]: { capability: 1.5, measured_cost: [1, 2.5] } },
  provisional: false,
  exact_shorthand: true,
  ...over,
});

const lines = (...rows: Fields[]): string => rows.map((row) => JSON.stringify(row) + "\n").join("");

const findingsRounds = (ref: string): Fields[] =>
  [1, 2, 3].map((round) => ({
    event: "review-round",
    ts: NOW,
    repo: "r",
    ref,
    run_id: `rr-${round}`,
    round,
    result: "findings",
  }));

function makeEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
  };
}

function runGit(work: string, env: Record<string, string>, ...args: string[]): string {
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  const fixed = { ...env, GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW };
  const run = spawnSync("git", ["-C", work, ...author, ...args], { env: fixed, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim();
}

function runOracle(work: string, env: Record<string, string>, args: string[]) {
  return spawnSync(orch.file, [...orch.lead, "dispatch-check", ...args], {
    cwd: work,
    encoding: "utf8",
    input: "",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env,
  });
}

type PlanCase = {
  name: string;
  ref: string;
  receiptRepo?: string;
  remoteName?: string;
  localIdentity?: boolean;
};

const planCases: PlanCase[] = [
  { name: "plan transfer with #6", ref: "#6" },
  { name: "plan transfer with bare 5", ref: "5" },
  { name: "plan transfer with PR-6", ref: "PR-6" },
  { name: "plan transfer with local ref_identity", ref: "#6", localIdentity: true },
  { name: "plan transfer without origin", ref: "#6", remoteName: "upstream" },
  {
    name: "plan transfer with same ref and receipt for another repo",
    ref: "#5",
    receiptRepo: "other",
  },
];

for (const spec of planCases) {
  await test(`dispatch-check shorthand F1: ${spec.name}`, () => {
    const sandbox = realpathSync(mkdtempSync("/tmp/dispatch-shorthand-f1-"));
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, "work");
      mkdirSync(home);
      mkdirSync(work);
      const env = makeEnv(home);
      assert.equal(spawnSync("git", ["init", "-q", work], { env }).status, 0);
      writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
      runGit(work, env, "add", "AGENTS.md");
      runGit(work, env, "commit", "-qm", "base");
      const base = runGit(work, env, "rev-parse", "HEAD");
      const remote = spec.remoteName ?? "origin";
      runGit(work, env, "update-ref", `refs/remotes/${remote}/main`, base);
      runGit(
        work,
        env,
        "symbolic-ref",
        `refs/remotes/${remote}/HEAD`,
        `refs/remotes/${remote}/main`,
      );
      writeFileSync(join(work, "change.txt"), "v1\n");
      runGit(work, env, "add", "change.txt");
      runGit(work, env, "commit", "-qm", "head");
      const head = runGit(work, env, "rev-parse", "HEAD");
      const planRepo = spec.receiptRepo ?? "r";
      const extraId =
        spec.localIdentity === true
          ? {
              ref_identity: { version: 1, kind: "local", namespace: planRepo, local_id: "my-plan" },
            }
          : {};
      writeFileSync(
        join(home, "ledger.jsonl"),
        lines(
          receipt({ repo: planRepo }),
          {
            event: "implementation",
            ts: NOW,
            repo: planRepo,
            ref: "my-plan",
            run_id: "i1",
            base,
            head,
            ...extraId,
          },
          {
            event: "review-round",
            ts: NOW,
            repo: planRepo,
            ref: "my-plan",
            run_id: "r1",
            base,
            head,
            round: 1,
            result: "clean",
            ...extraId,
          },
        ),
      );
      const args = ["--ref", spec.ref, "--selection", "sel-1", "--now", NOW];
      const actual = runDispatchCheck(args, {
        cwd: work,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS ?? "",
        repoRoot: work,
        env,
      });
      const expected = runOracle(work, env, args);
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.notEqual(expected.stdout, `action: ${scoped}\n`);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}

type EdgeCase = {
  name: string;
  ref: string;
  receiptOver?: Fields;
  extraRows?: Fields[];
  extraArgs?: string[];
  dir?: string;
  defers: boolean;
};

const edgeCases: EdgeCase[] = [
  {
    name: "F2 flattened https URL ref beside 3 rounds of #6",
    ref: "https-github.com-acme-r-pull-6",
    extraRows: findingsRounds("#6"),
    defers: true,
  },
  {
    name: "F2 flattened http URL ref beside 3 rounds of #6",
    ref: "http-github.com-acme-r-pull-6",
    extraRows: findingsRounds("#6"),
    defers: true,
  },
  {
    name: "F2 cleaned label a-b vs a/b",
    ref: "a-b",
    extraRows: findingsRounds("a/b"),
    defers: true,
  },
  {
    name: "F2 cleaned label a-b vs a b",
    ref: "a-b",
    extraRows: findingsRounds("a b"),
    defers: true,
  },
  {
    name: "F2 cleaned label r-6 vs r/6",
    ref: "r-6",
    extraRows: findingsRounds("r/6"),
    defers: true,
  },
  { name: "F2 item ref vs - rounds", ref: "item", extraRows: findingsRounds("-"), defers: true },
  { name: "F2 item ref vs !! rounds", ref: "item", extraRows: findingsRounds("!!"), defers: true },
  { name: "F3 receipt with pin true", ref: "5", receiptOver: { pin: true }, defers: true },
  { name: "F3 receipt with pinned true", ref: "5", receiptOver: { pinned: true }, defers: true },
  {
    name: "F3 receipt with disputed_authorship true",
    ref: "5",
    receiptOver: { disputed_authorship: true },
    defers: true,
  },
  {
    name: "F3 receipt with author_conflict true",
    ref: "5",
    receiptOver: { author_conflict: true },
    defers: true,
  },
  { name: "F4 non-ASCII checkout path josé/work", ref: "#6", dir: "josé/work", defers: false },
  { name: "F4 non-ASCII checkout path 日本/work", ref: "#6", dir: "日本/work", defers: false },
  { name: "F4 doubtful NEL trim edge", ref: "#6", dir: "work\u0085", defers: true },
  {
    name: "final-review range flags on a rangeless shorthand receipt",
    ref: "#6",
    extraArgs: ["--final-review", "--base", "a".repeat(40), "--head", "b".repeat(40)],
    defers: true,
  },
];

for (const spec of edgeCases) {
  await test(`dispatch-check shorthand ${spec.name}`, () => {
    const sandbox = realpathSync(mkdtempSync("/tmp/dispatch-shorthand-edges-"));
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, spec.dir ?? "work");
      mkdirSync(home);
      mkdirSync(work, { recursive: true });
      const env = makeEnv(home);
      assert.equal(spawnSync("git", ["init", "-q", work], { env }).status, 0);
      writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
      writeFileSync(
        join(home, "ledger.jsonl"),
        lines(receipt(spec.receiptOver), ...(spec.extraRows ?? [])),
      );
      if (!spec.defers) {
        assert.equal(toplevel({ cwd: work, env }), work);
        assert.equal(repoOf("", { cwd: work, env }), "r");
      }
      const args = [
        "--ref",
        spec.ref,
        "--selection",
        "sel-1",
        "--now",
        NOW,
        ...(spec.extraArgs ?? []),
      ];
      const actual = runDispatchCheck(args, {
        cwd: work,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS ?? "",
        repoRoot: work,
        env,
      });
      const expected = runOracle(work, env, args);
      if (spec.defers) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        if (spec.dir === undefined) assert.notEqual(expected.stdout, `action: ${scoped}\n`);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      assert.equal(expected.stdout, `action: ${scoped}\n`);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
