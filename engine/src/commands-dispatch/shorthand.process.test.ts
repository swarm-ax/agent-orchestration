import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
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
const caches = [".identity-cache.json", ".selection-cache.json"];

type Fields = Record<string, unknown>;

const policy = (name: string, extra = ""): string =>
  `# a\n\n## Orchestration\n\n- Repo-name: ${name}\n${extra}`;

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
  archive?: Fields[];
  raw?: string;
  repoName?: string;
  policyExtra?: string;
  origin?: string;
  git?: boolean;
  assets?: string;
  plans?: Record<string, string>;
  sub?: string;
  dir?: string;
  vars?: Record<string, string>;
  extra?: string[];
  omitEnv?: boolean;
  repoRoot?: "cwd";
  defers?: boolean;
  notScoped?: boolean;
  usageError?: string;
};

const refused: Case[] = [
  { name: "another shorthand", ref: "#6" },
  { name: "a bare number", ref: "5" },
  { name: "a different case", ref: "#5a", receipt: { ref: "#5A" } },
  { name: "a receipt without a ref", receipt: { ref: null } },
  { name: "another repository", repoName: "other" },
  { name: "a ref match with an unusable repository name", repoName: "a b" },
  { name: "a ref match outside a checkout", git: false },
  {
    name: "a ref match with a suspicious origin",
    repoName: "",
    origin: "https://github.com/acme/wt-abc.git",
  },
  { name: "another repository from a subdirectory", sub: "sub", repoName: "other" },
  { name: "another shorthand from a subdirectory", sub: "sub", ref: "#6" },
  { name: "a path-like receipt repository", receipt: { repo: "acme/r" } },
  { name: "a non-ASCII receipt repository", receipt: { repo: "r\u00e9" } },
  { name: "a non-ASCII receipt ref", receipt: { ref: "#5\u00e9" } },
  { name: "a reviewer shorthand mismatch", ref: "#6", receipt: { role: "reviewer" } },
  {
    name: "an orchestrator shorthand mismatch",
    ref: "#6",
    receipt: { role: "orchestrator", complexity: null, risk: null, rubric: null },
  },
  {
    name: "the origin of another repository",
    repoName: "",
    origin: "https://github.com/acme/app.git",
  },
  {
    name: "an origin with a user and no suffix",
    repoName: "",
    origin: "git@github.com:acme/app",
  },
  {
    name: "an aliased checkout differing from the receipt repository",
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      r: s\n",
  },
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
    name: "a paused plan beside a ref mismatch",
    ref: "#6",
    plans: { "p.md": '# P\n\n## Current state\n<!-- orch:paused {"plan":"wait"} -->\n' },
  },
  {
    name: "a ref mismatch beside unrelated rows and ignored events",
    ref: "#6",
    ledger: [
      { event: "implementation", run_id: "x1", repo: "a", ref: "#7", ts: NOW },
      { event: "select", run_id: "x3", repo: "r", ref: "acme/r#8", ts: NOW, cap_decision: "land" },
      { event: "review-round", run_id: "x4", repo: "r", ref: "#9", ts: NOW, round: 1 },
      { event: "friction", repo: "r", ref: "https://github.com/acme/r/issues/10", ts: NOW },
      { event: "gate", gate: "dispatch-check", repo: "r", ref: "#6", ts: NOW },
      { event: "usage", repo: "r", ref: "#6", ts: NOW },
      { event: "quota-sample", repo: "r", ref: "#6", ts: NOW },
      {
        event: "friction",
        repo: "r",
        ref: "#6",
        component: "skill:agent-orchestration",
        ts: NOW,
      },
      { event: "complete", repo: "r", ts: NOW },
    ],
  },
  {
    name: "a real select receipt shape with unverified ref_identity on ref mismatch",
    ref: "#6",
    receipt: {
      ref_identity: {
        version: 1,
        kind: "unverified",
        item_kind: "unknown",
        item_id: "5",
        claim: "",
      },
    },
  },
  {
    name: "a real select receipt shape with unverified ref_identity on repo mismatch",
    repoName: "other",
    receipt: {
      ref_identity: {
        version: 1,
        kind: "unverified",
        item_kind: "unknown",
        item_id: "5",
        claim: "",
      },
    },
  },
  {
    name: "a receipt stored in an archive segment",
    ref: "#6",
    archive: [receipt()],
    ledger: [],
  },
  {
    name: "a ref mismatch with an invalid worker run flag",
    ref: "#6",
    extra: ["--worker-run", "bad id"],
  },
  {
    name: "a receipt with explicit null base and head",
    ref: "#6",
    receipt: { base: null, head: null },
  },
  {
    name: "a ref mismatch with dispatch verify off",
    ref: "#6",
    assets: "preferences:\n  dispatch:\n    verify: off\n",
  },
];

const allowed: Case[] = [
  { name: "the same ref and repository" },
  {
    name: "the origin of the same repository",
    repoName: "",
    origin: "https://github.com/acme/r.git",
  },
  {
    name: "an aliased checkout matching the receipt repository",
    receipt: { repo: "s" },
    assets: "preferences:\n  ledger:\n    repo_aliases:\n      r: s\n",
  },
  {
    name: "unrelated rows beside a match",
    ledger: [{ event: "complete", ts: NOW, repo: "r", ref: "#5" }],
  },
];

const harmless: Case[] = [
  {
    name: "non-controlling reports in multiple repositories",
    ref: "#6",
    ledger: [
      { event: "report", repo: "other", ref: "#6", ts: NOW },
      { event: "report", repo: "third", ref: "6", ts: NOW },
    ],
  },
  {
    name: "a non-controlling report with an unverified identity",
    ref: "#6",
    ledger: [
      {
        event: "report",
        repo: "other",
        ref: "#6",
        ts: NOW,
        ref_identity: {
          version: 1,
          kind: "unverified",
          item_kind: "unknown",
          item_id: "6",
          claim: "",
        },
      },
    ],
  },
];

const deferred: Case[] = [
  ...[
    { event: "report", repo: "r", ref: "#6", cap_decision: "land" },
    { event: "report", repo: "other", ref: "#6", ref_shadow: [] },
    { event: "report", repo: "other", ref: "#6", blocking: true },
    { event: "report", repo: "other", ref: "#6", obligation: "review" },
    { event: "report", repo: "other", ref: "#6", ref_identity: { kind: "local", local_id: "6" } },
    { event: "report", repo: "other", ref: "#6%" },
    { event: "report", repo: "other", ref: "#6é" },
    { event: "report", repo: "other", ref: ["#6"] },
    { event: "identity-correction", repo: "other", ref: "#6" },
  ].map((row, index) => ({ name: `unsafe report evidence ${index}`, ref: "#6", ledger: [row] })),
  { name: "a ref match with duplicate Repo-name", policyExtra: "- Repo-name: other\n" },
  { name: "a non-ASCII ref", ref: "#5\u00e9" },
  { name: "a full ref", ref: "acme/r#5" },
  { name: "a URL", ref: "https://github.com/acme/r/issues/5" },
  { name: "a padded ref", ref: " #5" },
  { name: "a trailing-space ref", ref: "#6 " },
  { name: "a trailing-hyphen ref", ref: "#6-" },
  {
    name: "a checkout folder ending in U+FEFF",
    dir: "work\ufeff",
    origin: "https://github.com/acme/app.git",
    notScoped: true,
  },
  {
    name: "a checkout folder ending in U+FEFF from a subdirectory with Skill-version",
    dir: "work\ufeff",
    sub: "sub",
    ref: "#6",
    policyExtra: "- Skill-version: 999.0.0\n",
    repoRoot: "cwd",
    notScoped: true,
  },
  {
    name: "a steered relative GIT_DIR from a subdirectory",
    sub: "sub",
    repoName: "",
    origin: "https://github.com/acme/app.git",
    receipt: { repo: "work" },
    vars: { GIT_DIR: "../.git", GIT_WORK_TREE: ".." },
    notScoped: true,
  },
  {
    name: "a steered relative GIT_DIR with Skill-version pin on ref mismatch",
    sub: "sub",
    ref: "#6",
    policyExtra: "- Skill-version: 999.0.0\n",
    repoRoot: "cwd",
    vars: { GIT_DIR: "../.git", GIT_WORK_TREE: ".." },
    notScoped: true,
  },
  {
    name: "an origin ending in U+FEFF",
    repoName: "",
    origin: "https://github.com/acme/app.git\ufeff",
    receipt: { repo: "app.git\ufeff" },
    notScoped: true,
  },
  { name: "any git variable", vars: { GIT_CONFIG_NOSYSTEM: "1" }, notScoped: true },
  {
    name: "an invalid review.repo_transfers",
    ref: "#6",
    assets: "preferences:\n  review:\n    repo_transfers: bad\n",
    notScoped: true,
  },
  {
    name: "a valid review.repo_transfers map",
    ref: "#6",
    assets:
      "preferences:\n  review:\n    repo_transfers:\n      github.com/acme/r: github.com/acme/s\n",
    ledger: [{ event: "select", run_id: "other", repo: "s", ref: "#6", ts: NOW }],
  },
  ...["#6 ", "https://github.com/acme/r/issues/6?x=1", "#06", "pr-6", "pr_6", "acme/r#6"].map(
    (label) => ({
      name: `a select with cap_decision spelling the item as ${JSON.stringify(label)}`,
      ref: "#6",
      ledger: [
        { event: "select", run_id: "x3", repo: "r", ref: label, ts: NOW, cap_decision: "land" },
      ],
    }),
  ),
  ...["#06", "pr_6"].map((label) => ({
    name: `a review-round spelling the item as ${JSON.stringify(label)}`,
    ref: "#6",
    ledger: [
      {
        event: "review-round",
        run_id: "x4",
        repo: "r",
        ref: label,
        ts: NOW,
        round: 1,
        outcome: "findings",
      },
    ],
  })),
  {
    name: "a review-cap row for the requested ref",
    ref: "#6",
    ledger: [{ event: "review-cap", repo: "r", ref: "#6", decision: "final-review", ts: NOW }],
    notScoped: true,
  },
  {
    name: "a row whose ref_identity spells the requested item",
    ref: "#6",
    ledger: [
      {
        event: "select",
        run_id: "x3",
        repo: "r",
        ref: "unrelated",
        ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "#6" },
        ts: NOW,
        cap_decision: "land",
      },
    ],
  },
  {
    name: "a malformed JSON line in the ledger",
    ref: "#6",
    raw: "{oops\n",
    notScoped: true,
  },
  {
    name: "an array line in the ledger",
    ref: "#6",
    raw: "[1]\n",
    notScoped: true,
  },
  {
    name: "a scalar line in the ledger",
    ref: "#6",
    raw: "5\n",
    notScoped: true,
  },
  {
    name: "an identity-correction row in the ledger",
    ref: "#6",
    ledger: [{ event: "identity-correction", repo: "r", ts: NOW }],
  },
  {
    name: "an encoded label on another ledger row",
    ref: "#6",
    ledger: [{ event: "select", run_id: "x3", repo: "r", ref: "r#%36", ts: NOW }],
  },
  {
    name: "a receipt with only a base",
    ref: "#6",
    receipt: { base: "a".repeat(40) },
    notScoped: true,
  },
  {
    name: "a receipt with an empty-string base",
    ref: "#6",
    receipt: { base: "" },
    notScoped: true,
  },
  { name: "a receipt without exact_shorthand", receipt: { exact_shorthand: undefined } },
  { name: "a non-boolean exact_shorthand", receipt: { exact_shorthand: 1 } },
  { name: "a false exact_shorthand", receipt: { exact_shorthand: false } },
  { name: "missing environment variables", ref: "#6", omitEnv: true },
  { name: "mismatched repoRoot from a subdirectory", sub: "sub", ref: "#6", repoRoot: "cwd" },
];

const cases: Case[] = [
  {
    name: "an invalid URL ref",
    ref: "https://[bad/a/b/issues/6",
    usageError: "invalid --ref URL; supply a valid URL without credentials",
  },
  ...refused.map((spec) => ({ ...spec, defers: false })),
  ...harmless.map((spec) => ({ ...spec, defers: false })),
  ...allowed.map((spec) => ({ ...spec, defers: true, notScoped: true })),
  ...deferred.map((spec) => ({ ...spec, defers: true })),
];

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

function setupSandbox(spec: Case, sandbox: string) {
  const home = join(sandbox, "home");
  const work = join(sandbox, spec.dir ?? "work");
  mkdirSync(work);
  mkdirSync(home);
  const ledgerRows = (spec.ledger ?? []).map((row) => ({ run_id: "other", ...row }));
  if (spec.archive !== undefined) {
    writeFileSync(join(home, "ledger.jsonl.archive-0000000000000001"), lines(...spec.archive));
    writeFileSync(join(home, "ledger.jsonl"), lines(...ledgerRows) + (spec.raw ?? ""));
  } else {
    writeFileSync(
      join(home, "ledger.jsonl"),
      lines(receipt(spec.receipt), ...ledgerRows) + (spec.raw ?? ""),
    );
  }
  if (spec.assets !== undefined) writeFileSync(join(home, "assets.yaml"), spec.assets);
  for (const [name, text] of Object.entries(spec.plans ?? {})) {
    const target = join(home, "plans", name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
  };
  if (spec.git !== false) {
    assert.equal(spawnSync("git", ["init", "-q", work], { env }).status, 0);
    const name = spec.repoName ?? "r";
    if (name !== "") writeFileSync(join(work, "AGENTS.md"), policy(name, spec.policyExtra));
    if (spec.origin !== undefined)
      assert.equal(
        spawnSync("git", ["-C", work, "remote", "add", "origin", spec.origin], { env }).status,
        0,
      );
  }
  if (spec.sub !== undefined) mkdirSync(join(work, spec.sub));
  return { home, work, cwd: spec.sub === undefined ? work : join(work, spec.sub), env };
}

for (const spec of cases) {
  await test(`dispatch-check shorthand receipt: ${spec.name}`, () => {
    const sandbox = realpathSync(mkdtempSync("/tmp/dispatch-shorthand-"));
    try {
      const { home, work, cwd, env } = setupSandbox(spec, sandbox);
      const run = { ...env, ...spec.vars };
      const args = [
        "--ref",
        spec.ref ?? "#5",
        "--selection",
        "sel-1",
        "--now",
        NOW,
        ...(spec.extra ?? []),
      ];
      const before = [written(home), written(work)];
      const actual = runDispatchCheck(args, {
        cwd,
        assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: spec.repoRoot === "cwd" ? cwd : work,
        env: spec.omitEnv === true ? undefined : run,
      });
      assert.deepEqual([written(home), written(work)], before, "the port must not write");
      const expected = spawnSync(orch.file, [...orch.lead, "dispatch-check", ...args], {
        cwd,
        encoding: "utf8",
        input: "",
        timeout: PROCESS_HANG_TIMEOUT_MS,
        env: run,
      });
      if (spec.defers === true) {
        assert.equal(actual.status, "defer", JSON.stringify(actual));
        if (spec.notScoped === true) assert.ok(!expected.stdout.includes(scoped), expected.stdout);
        return;
      }
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.equal(actual.exitCode, expected.status);
      if (spec.usageError === undefined) {
        assert.equal(expected.stdout, `action: ${scoped}\n`);
      } else {
        assert.equal(expected.status, 2);
        assert.equal(expected.stdout, "");
        assert.equal(
          expected.stderr,
          "usage: orch.py dispatch-check [options] [--repo-dir DIR]\n" +
            `orch.py dispatch-check: error: ${spec.usageError}\n`,
        );
        assert.deepEqual([written(home), written(work)], before, "the oracle must not write");
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
}
