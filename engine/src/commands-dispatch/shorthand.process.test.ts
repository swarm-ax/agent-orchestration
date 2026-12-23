import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { runDispatchCheck } from "./entry.ts";

// `require_shorthand_receipt_scope`: a bare `#N` receipt binds only the ref and repository of its
// select. Each case runs the port and the repo's orch.py in the same sandbox: a refusal must match
// byte for byte, anything the port cannot model must defer, and the port writes nothing.
const root = new URL("../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

const NOW = "2026-03-02T12:00:00+00:00";
const rung = "claude:claude-opus-5-5@high";
const policy = (name: string): string => `# a\n\n## Orchestration\n\n- Repo-name: ${name}\n`;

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

type Case = {
  name: string;
  ref?: string;
  receipt?: Fields;
  ledger?: Fields[];
  /** Lines appended to the ledger as they are. */
  raw?: string;
  repoName?: string;
  origin?: string;
  git?: boolean;
  assets?: string;
  /** The command runs from this folder of the checkout. */
  sub?: string;
  /** Name of the checkout folder (default `work`). */
  dir?: string;
  /** Extra environment for the port and for Python. */
  vars?: Record<string, string>;
  defers?: boolean;
  /** Python gets past the scope check, so the port must hand the command back. */
  passes?: boolean;
};

const refused: Case[] = [
  { name: "another shorthand", ref: "#6" },
  { name: "a bare number", ref: "5" },
  { name: "a different case", ref: "#5a", receipt: { ref: "#5A" } },
  { name: "a receipt without a ref", receipt: { ref: null } },
  { name: "another repository", repoName: "other" },
  { name: "a path-like receipt repository", receipt: { repo: "acme/r" } },
  { name: "a non-ASCII receipt repository", receipt: { repo: "r\u00e9" } },
  { name: "a non-ASCII receipt ref", receipt: { ref: "#5\u00e9" } },
  {
    name: "the origin of another repository",
    repoName: "",
    origin: "https://github.com/acme/app.git",
  },
  { name: "an origin with a user and no suffix", repoName: "", origin: "git@github.com:acme/app" },
  {
    name: "a shorthand receipt that is already bound",
    ledger: [
      { event: "select", run_id: "sel-1", worker_run: "run-1", ts: "2026-03-02T11:30:00+00:00" },
    ],
    ref: "#6",
  },
  {
    name: "an expired but bound receipt",
    receipt: { ts: "2026-02-20T11:00:00+00:00" },
    ledger: [
      { event: "select", run_id: "sel-1", worker_run: "run-1", ts: "2026-03-02T11:30:00+00:00" },
    ],
    ref: "#6",
  },
  { name: "a ref mismatch outside a checkout", git: false, ref: "#6" },
  {
    name: "a ref mismatch with repository aliases",
    ref: "#6",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      r: s\n",
  },
  {
    name: "a ref mismatch beside unrelated rows",
    ref: "#6",
    ledger: [{ event: "complete", ts: NOW, repo: "r", ref: "#5" }],
  },
  {
    name: "a review preference",
    ref: "#6",
    assets: "preferences:\n  review:\n    max_rounds: 2\n",
  },
  { name: "a malformed ledger line", ref: "#6", raw: "{oops\n" },
  { name: "a non-object ledger line", ref: "#6", raw: "[1]\n\n" },
  {
    name: "rows of other items",
    ref: "#6",
    ledger: [
      { event: "implementation", run_id: "x1", repo: "a", ref: "#7", ts: NOW },
      { event: "select", run_id: "x3", repo: "r", ref: "acme/r#8", ts: NOW, cap_decision: "land" },
      { event: "complete", run_id: "x4", repo: "r", ref: "#9", ts: NOW, blocking: true },
      { event: "friction", repo: "r", ref: "https://github.com/acme/r/issues/10", ts: NOW },
      { event: "complete", repo: "r", ts: NOW },
    ],
  },
];

const allowed: Case[] = [
  { name: "the same ref and repository" },
  {
    name: "the origin of the same repository",
    repoName: "",
    origin: "https://github.com/acme/r.git",
  },
  { name: "unrelated rows", ledger: [{ event: "complete", ts: NOW, repo: "r", ref: "#5" }] },
];

const deferred: Case[] = [
  { name: "a ref match outside a checkout", git: false },
  {
    name: "a ref match with repository aliases",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      r: s\n",
  },
  { name: "a ref match with an unusable repository name", repoName: "a b" },
  {
    name: "a ref match with a suspicious origin",
    repoName: "",
    origin: "https://github.com/acme/wt-abc.git",
  },
  { name: "a non-ASCII ref", ref: "#5\u00e9" },
  { name: "a full ref", ref: "acme/r#5" },
  { name: "a URL", ref: "https://github.com/acme/r/issues/5" },
  { name: "a padded ref", ref: " #5" },
  {
    name: "a ref with a trailing space beside its full spelling",
    ref: "#6 ",
    ledger: [
      { event: "select", run_id: "x3", repo: "r", ref: "acme/r#6", ts: NOW, cap_decision: "land" },
    ],
  },
  {
    name: "a URL with a query beside its full spelling",
    ref: "https://github.com/acme/r/issues/6?x=1",
    ledger: [
      { event: "select", run_id: "x3", repo: "r", ref: "acme/r#6", ts: NOW, cap_decision: "land" },
    ],
  },
  { name: "an invalid URL ref", ref: "https://[bad/a/b/issues/6" },
  {
    name: "a checkout folder ending in U+FEFF",
    dir: "work\ufeff",
    origin: "https://github.com/acme/app.git",
    passes: true,
  },
  {
    name: "a steered git directory",
    sub: "sub",
    repoName: "",
    origin: "https://github.com/acme/app.git",
    receipt: { repo: "work" },
    vars: { GIT_DIR: "../.git", GIT_WORK_TREE: ".." },
    passes: true,
  },
  {
    name: "an origin ending in U+FEFF",
    repoName: "",
    origin: "https://github.com/acme/app.git\ufeff",
    receipt: { repo: "app.git\ufeff" },
    passes: true,
  },
  { name: "any git variable", vars: { GIT_CONFIG_NOSYSTEM: "1" }, passes: true },
  {
    name: "an invalid review.repo_transfers",
    ref: "#6",
    assets: "preferences:\n  review:\n    repo_transfers: bad\n",
    passes: true,
  },
  {
    name: "a valid review.repo_transfers map",
    ref: "#6",
    assets:
      "preferences:\n  review:\n    repo_transfers:\n      github.com/acme/r: github.com/acme/s\n",
    ledger: [{ event: "select", run_id: "other", repo: "s", ref: "#6", ts: NOW }],
  },
  {
    name: "rows that spell the requested item otherwise",
    ref: "#6",
    passes: true,
    ledger: [
      { event: "implementation", run_id: "x1", repo: "a", ref: "#6", ts: NOW },
      { event: "implementation", run_id: "x2", repo: "b", ref: "#6", ts: NOW },
      { event: "select", run_id: "x3", repo: "r", ref: "acme/r#6", ts: NOW, cap_decision: "land" },
      { event: "complete", run_id: "x4", repo: "r", ref: "#6", ts: NOW, blocking: true },
      { event: "friction", repo: "r", ref: "https://github.com/acme/r/issues/6", ts: NOW },
    ],
  },
  {
    name: "a review round on the ledger",
    ledger: [{ event: "review-round", repo: "r", ref: "#9", ts: NOW }],
  },
  {
    name: "a review cap on the ledger",
    ledger: [{ event: "review-cap", repo: "r", ref: "#9", ts: NOW }],
  },
  {
    name: "a ref mismatch with a review round",
    ref: "#6",
    ledger: [{ event: "review-round", repo: "r", ref: "#9", ts: NOW }],
  },
  {
    name: "an orchestrator receipt",
    receipt: { role: "orchestrator", complexity: null, risk: null, rubric: null },
  },
  {
    name: "a ref mismatch for an orchestrator receipt",
    ref: "#6",
    receipt: { role: "orchestrator", complexity: null, risk: null, rubric: null },
  },
  { name: "a reviewed range", ref: "#6", receipt: { base: "a".repeat(40), head: "b".repeat(40) } },
  { name: "a receipt with only a base", ref: "#6", receipt: { base: "a".repeat(40) } },
  { name: "a receipt that is not an exact shorthand", receipt: { exact_shorthand: undefined } },
  { name: "a non-boolean exact_shorthand", receipt: { exact_shorthand: 1 } },
  { name: "a false exact_shorthand", receipt: { exact_shorthand: false } },
];

const cases: Case[] = [
  ...refused.map((spec) => ({ ...spec, defers: false })),
  ...allowed.map((spec) => ({ ...spec, defers: true, passes: true })),
  ...deferred.map((spec) => ({ ...spec, defers: true })),
];

const scoped = "pass the same --ref and repository used for select";
const caches = [".identity-cache.json", ".selection-cache.json"];
function tree(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => !name.split("/").includes(".git"))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      return [name, statSync(path).isFile() ? readFileSync(path, "latin1") : "/"] as [
        string,
        string,
      ];
    });
}
const written = (dir: string): [string, string][] =>
  tree(dir).filter(([name]) => !caches.some((suffix) => name.endsWith(suffix)));

for (const spec of cases) {
  await test(`dispatch-check shorthand receipt: ${spec.name}`, () => {
    const sandbox = mkdtempSync("/tmp/dispatch-shorthand-");
    try {
      const home = join(sandbox, "home");
      const work = join(sandbox, spec.dir ?? "work");
      mkdirSync(work);
      mkdirSync(dirname(join(home, "x")), { recursive: true });
      writeFileSync(
        join(home, "ledger.jsonl"),
        lines(
          receipt(spec.receipt),
          ...(spec.ledger ?? []).map((row) => ({ run_id: "other", ...row })),
        ),
      );
      if (spec.assets !== undefined) writeFileSync(join(home, "assets.yaml"), spec.assets);
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
        LANG: "C.UTF-8",
        PYTHONDONTWRITEBYTECODE: "1",
      };
      if (spec.git !== false) {
        assert.equal(spawnSync("git", ["init", "-q", work], { env }).status, 0);
        const name = spec.repoName ?? "r";
        if (name !== "") writeFileSync(join(work, "AGENTS.md"), policy(name));
        if (spec.origin !== undefined)
          assert.equal(
            spawnSync("git", ["-C", work, "remote", "add", "origin", spec.origin], { env }).status,
            0,
          );
      }
      if (spec.sub !== undefined) mkdirSync(join(work, spec.sub));
      const cwd = spec.sub === undefined ? work : join(work, spec.sub);
      const run = { ...env, ...spec.vars };
      const args = ["--ref", spec.ref ?? "#5", "--selection", "sel-1", "--now", NOW];
      const before = [written(home), written(work)];
      const actual = runDispatchCheck(
        args,
        {
          cwd,
          assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: work,
        },
        run,
      );
      assert.deepEqual([written(home), written(work)], before, "the port must not write");
      const expected = spawnSync(orch.file, [...orch.lead, "dispatch-check", ...args], {
        cwd,
        encoding: "utf8",
        input: "",
        timeout: 60_000,
        env: run,
      });
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        if (spec.passes === true) assert.ok(!expected.stdout.includes(scoped), expected.stdout);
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
