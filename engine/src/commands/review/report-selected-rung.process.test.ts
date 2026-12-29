// Differential tests for `_selected_rung` / `selectedRung` through real `admitRound` +
// `runReviewRoundCommand` vs Python `orch.py review-round` (R4a ord=390).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { UNKNOWN_RUNG } from "./report-inputs.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const ROOT = realpathSync(new URL("../../../../", import.meta.url).pathname);
const ORCH = join(ROOT, "skills/agent-orchestration/scripts/orch.py");
const REF = "i-deadbeef";
const REPO = "sample-repo";
const IMPL_MODEL = "claude-sonnet-5-6";
const REV_MODEL = "claude-opus-5-6";
const OTHER_MODEL = "claude-haiku-5-5";
const IMPL_RUN = "impl-run-1";
const REF_ID = { version: 1, kind: "local", namespace: REPO, local_id: REF };

const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C.UTF-8",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

const tempRoot = mkdtempSync(join(tmpdir(), "report-selected-rung-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const repoDir = join(tempRoot, REPO);
mkdirSync(repoDir);
const git = (...args: string[]) =>
  execFileSync("git", ["-C", repoDir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
git("init", "-b", "main");
writeFileSync(join(repoDir, "a.txt"), "base\n");
git("add", "a.txt");
git("commit", "-m", "base");
const BASE = git("rev-parse", "HEAD");
writeFileSync(join(repoDir, "a.txt"), "r1\n");
git("add", "a.txt");
git("commit", "-m", "r1");
const R1_HEAD = git("rev-parse", "HEAD");
writeFileSync(join(repoDir, "a.txt"), "r2\n");
git("add", "a.txt");
git("commit", "-m", "r2");
const R2_HEAD = git("rev-parse", "HEAD");

const ASSETS = join(tempRoot, "assets.yaml");
writeFileSync(ASSETS, "providers:\n  claude-code:\n    enabled: true\n");

function selectBundle(
  role: "implementer" | "reviewer",
  runId: string,
  model: string,
  effort: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown>[] {
  const rung = `claude-code:${model}@${effort}`;
  return [
    {
      event: "select-receipt",
      ts: "2026-11-01T10:00:00+00:00",
      repo: REPO,
      ref: REF,
      ref_identity: REF_ID,
      role,
      run_id: runId,
      provider_instance: "claude-code",
      rung,
      service_tier: "default",
      provisional: false,
      candidates: [rung],
      complexity: "hard",
      risk: "high",
      rubric: "default",
      score_breakdown: { base: 1.5 },
      task_shape: "feature",
    },
    {
      event: "select",
      ts: "2026-11-01T10:00:01+00:00",
      repo: REPO,
      ref: REF,
      ref_identity: REF_ID,
      role,
      run_id: runId,
      provider: "claude-code",
      model,
      effort,
      provider_instance: "claude-code",
      rung,
      requested: rung,
      worker: `worker-${runId}`,
      worker_run: role === "implementer" ? IMPL_RUN : `rev-${runId}`,
      verified: false,
      provisional: false,
      exact_run: true,
      ...extra,
    },
    {
      event: "dispatch-check",
      ts: "2026-11-01T10:00:02+00:00",
      repo: REPO,
      ref: REF,
      ref_identity: REF_ID,
      result: "unverified",
      provider: "claude-code",
      provider_instance: "claude-code",
      harness: "claude-code",
      mismatches: [],
      missing: ["model"],
      request: runId,
    },
  ];
}

const PRIOR_REVIEW: Record<string, unknown> = {
  event: "review-round",
  ts: "2026-11-01T10:01:00+00:00",
  repo: REPO,
  ref: REF,
  ref_identity: REF_ID,
  role: "reviewer",
  run_id: "rev-run-1",
  base: BASE,
  head: R1_HEAD,
  result: "findings",
  finding_classes: { other: 2 },
  provider: "claude-code",
  model: REV_MODEL,
  effort: "high",
  implementer: IMPL_MODEL,
  family: "anthropic",
  author_family: "anthropic",
  relation: "same-family",
  dirty: false,
  exact_run: true,
  evidence: ["ev1"],
};

let seq = 0;

function runBoth(priorRows: readonly Record<string, unknown>[]) {
  const id = ++seq;
  const pyLedger = join(tempRoot, `py-${id}.jsonl`);
  const tsLedger = join(tempRoot, `ts-${id}.jsonl`);
  const content = priorRows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  writeFileSync(pyLedger, content);
  writeFileSync(tsLedger, content);

  const common = [
    "--repo-dir",
    repoDir,
    "--repo-name",
    REPO,
    "--ref",
    REF,
    "--run-id",
    "rev-run-2",
    "--base",
    BASE,
    "--head",
    R2_HEAD,
    "--delta-from",
    R1_HEAD,
    "--result",
    "regression",
    "--finding-class",
    "other=4",
    "--finding-class",
    "follow-up=4",
    "--reviewer",
    `claude-code:${REV_MODEL}@high`,
    "--implementer",
    IMPL_MODEL,
    "--evidence",
    "ev2",
    "--now",
    "2026-11-01T10:02:00+00:00",
    "--assets",
    ASSETS,
  ];

  const env = { ...GIT_ENV, HOME: tempRoot };
  const py = spawnSync("python3", [ORCH, "review-round", ...common, "--ledger", pyLedger], {
    cwd: ROOT,
    env,
    encoding: "utf8",
  });
  const ts = runReviewRoundCommand([...common, "--ledger", tsLedger], {
    cwd: ROOT,
    env,
    home: tempRoot,
  });
  assert.equal(ts.status, "handled", `TS deferred: ${ts.status === "defer" ? ts.reason : ""}`);
  assert.equal(ts.exitCode, py.status, `exitCode mismatch\nPY: ${py.stderr}\nTS: ${ts.stderr}`);
  assert.equal(ts.stdout, py.stdout);
  assert.equal(ts.stderr, py.stderr);
  assert.equal(py.status, 0);
  return ts.stdout;
}

void test("ord=390: regression escalation resolves implementer select rung under real admission", () => {
  const stdout = runBoth([
    ...selectBundle("implementer", "sel-impl-1", IMPL_MODEL, "low"),
    ...selectBundle("reviewer", "sel-rev-1", REV_MODEL, "high"),
    PRIOR_REVIEW,
    ...selectBundle("reviewer", "sel-rev-2", REV_MODEL, "high"),
  ]);
  assert.ok(stdout.includes(`--current claude-code:${IMPL_MODEL}@low --cause rework`));
  assert.ok(!stdout.includes(UNKNOWN_RUNG));
});

void test("verified effective rung with float fields in select row overrides requested rung", () => {
  const stdout = runBoth([
    ...selectBundle("implementer", "sel-impl-1", IMPL_MODEL, "low", {
      verified: true,
      effective: `claude-code:${IMPL_MODEL}@high`,
      score_breakdown: { base: 1.5 },
    }),
    PRIOR_REVIEW,
  ]);
  assert.ok(stdout.includes(`--current claude-code:${IMPL_MODEL}@high --cause rework`));
});

void test("multiple matching implementer selections resolve to the last rung", () => {
  const stdout = runBoth([
    ...selectBundle("implementer", "sel-impl-1", IMPL_MODEL, "low"),
    ...selectBundle("implementer", "sel-impl-2", IMPL_MODEL, "medium"),
    PRIOR_REVIEW,
  ]);
  assert.ok(stdout.includes(`--current claude-code:${IMPL_MODEL}@medium --cause rework`));
});

void test("unknown implementer (no implementer select row) emits UNKNOWN_RUNG matching Python", () => {
  const stdout = runBoth([
    ...selectBundle("reviewer", "sel-rev-1", REV_MODEL, "high"),
    PRIOR_REVIEW,
  ]);
  assert.ok(stdout.includes(`--current ${UNKNOWN_RUNG} --cause rework`));
});

void test("mismatched implementer model in select row emits UNKNOWN_RUNG matching Python", () => {
  const stdout = runBoth([
    ...selectBundle("implementer", "sel-impl-1", OTHER_MODEL, "low"),
    PRIOR_REVIEW,
  ]);
  assert.ok(stdout.includes(`--current ${UNKNOWN_RUNG} --cause rework`));
});
