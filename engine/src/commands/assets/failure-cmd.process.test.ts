// Inventory (AC-16c failure command orchestrator):
// - Refusal routing: cls === "refusal" and refusalRecorded replay override
// - Non-refusal friction row parity + (event, repo, ref, error_hash) dedup
// - --known match/rerun/invalid, quota/reset, rate-limit (delay/TPM/repeat/stop)
// - infra, context-cap, tool (1st/2nd/capped), unknown, MAX_RETRIES stop, ok reset
// - --full detail lines, --dry-run no-write, --now without explicit ledger skip note
// - Unreadable provider note/actions, explicit --repo missing policy note, Repo-name unknown
// - Missing --role exit 1, harness & capability_field & provider_instance enrichment
// - Defer-before-write: zero output, no lockfile, unmutated ledger bytes, writeGuard clean
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { type FailureEnv } from "./failure-args.ts";
import { runFailureCommand } from "./entry-failure-cmd.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const HOST = "0123456789abcdef0123456789abcdef\n";
const NOW = "2026-06-15T12:00:00Z";
const BASE_ASSETS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";

type Box = {
  dir: string;
  home: string;
  repo: string;
  assetsPath: string;
  ledger: string;
  env: FailureEnv;
};

function makeBox(
  t: TestContext,
  opts?: { assets?: string; policy?: string; repoName?: string },
): Box {
  const dir = mkdtempSync(join(tmpdir(), "ao-ac16c-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const state = join(home, ".local/state/agent-orchestration");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(state, "host-id"), HOST, { mode: 0o600 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, opts?.assets ?? BASE_ASSETS);
  const policyText =
    opts?.policy ??
    `# Orchestration\n\n- Repo-name: ${opts?.repoName ?? "sample-repo"}\n`;
  if (policyText !== "") writeFileSync(join(repo, ".agents/orchestration.md"), policyText);
  const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  execFileSync("git", ["init", "-q", repo], { env: gitEnv });
  if (policyText === "") {
    execFileSync(
      "git",
      ["-C", repo, "remote", "add", "origin", "https://github.com/acme/sample-repo.git"],
      { env: gitEnv },
    );
  }
  const env: FailureEnv = {
    cwd: repo,
    assetsPath,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
    },
    skillVersion: "0.144.6",
    durable: false,
  };
  return { dir, home, repo, assetsPath, ledger: join(home, "ledger.jsonl"), env };
}

function runPy(box: Box, argv: string[], extraEnv?: Record<string, string>) {
  const res = spawnSync("python3", ["-I", "-B", ORCH, "failure", ...argv], {
    cwd: box.repo,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
      ...extraEnv,
    },
  });
  return { code: res.status ?? -1, stdout: res.stdout, stderr: res.stderr };
}

function readRows(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function stripMeta(row: Record<string, unknown>): Record<string, unknown> {
  const { idempotency_key: _i, skill_version: _s, ...rest } = row;
  return rest;
}

function assertMatchesPy(
  t: TestContext,
  argv: string[],
  opts?: {
    assets?: string;
    policy?: string;
    repoName?: string;
    seed?: Record<string, unknown>[];
    extraEnv?: Record<string, string>;
  },
) {
  const tsBox = makeBox(t, opts);
  const pyBox = makeBox(t, opts);
  if (opts?.seed) {
    const body = opts.seed.map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(tsBox.ledger, body);
    writeFileSync(pyBox.ledger, body);
  }
  const pyLedger = join(pyBox.home, "ledger.jsonl");
  const tsEnv: FailureEnv = {
    ...tsBox.env,
    env: { ...tsBox.env.env, ...opts?.extraEnv },
  };
  const tsArgs = [...argv, "--ledger", tsBox.ledger, "--repo", tsBox.repo];
  const pyArgs = [...argv, "--ledger", pyLedger, "--repo", pyBox.repo];
  resetWrite();
  const res = runFailureCommand(tsArgs, tsEnv);
  assert.equal(res.status, "handled", res.status === "defer" ? res.reason : "");
  const py = runPy(pyBox, pyArgs, opts?.extraEnv);
  const norm = (s: string) => s.replaceAll(tsBox.repo, "<REPO>").replaceAll(pyBox.repo, "<REPO>");
  assert.equal(res.exitCode, py.code, `stdout TS=${res.stdout} PY=${py.stdout}`);
  assert.equal(norm(res.stdout), norm(py.stdout), `args=${argv.join(" ")}`);
  assert.equal(res.stderr, py.stderr);
  assert.deepEqual(readRows(tsBox.ledger).map(stripMeta), readRows(pyLedger).map(stripMeta));
  return { tsBox, res };
}

await test("refusal routing: cls refusal and refusalRecorded replay override match Python", (t) => {
  const assets =
    "version: 1\npreferences:\n  refusal:\n    patterns:\n      '*':\n        - '^policy_block$'\nproviders:\n  - id: claude\n    status: ok\n";
  assertMatchesPy(
    t,
    [
      "finish_reason=policy_block",
      "--ref",
      "item-1",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--run-id",
      "run-ref-1",
      "--now",
      NOW,
      "--full",
    ],
    { assets },
  );
  // Prior refusal row on run-ref-2 forces refusal replay even for non-refusal text.
  assertMatchesPy(
    t,
    [
      "ordinary unknown boom",
      "--ref",
      "item-1",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--run-id",
      "run-ref-2",
      "--now",
      NOW,
    ],
    {
      assets,
      seed: [
        {
          event: "friction",
          ts: "2026-06-15T11:55:00+00:00",
          repo: "sample-repo",
          ref: "item-1",
          category: "refusal",
          severity: "P2",
          role: "implementer",
          provider: "claude",
          provider_given: true,
          run_id: "run-ref-2",
          family: "anthropic",
          failure_class: "refusal",
        },
      ],
    },
  );
});

await test("non-refusal friction append, enrichment, dedup, and dry-run match Python", (t) => {
  const { tsBox } = assertMatchesPy(
    t,
    [
      "model does not support reasoning effort",
      "--ref",
      "item-2",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--now",
      NOW,
    ],
    { extraEnv: { AGENT_ORCHESTRATION_HARNESS: "t3" } },
  );
  const rows1 = readRows(tsBox.ledger);
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0]?.capability_field, "effort");
  assert.equal(rows1[0]?.harness, "t3");
  assert.equal(rows1[0]?.provider_instance, "claude");
  assert.equal(rows1[0]?.component, "skill:agent-orchestration");
  // Same (event, repo, ref, error_hash) dedups second write.
  const second = runFailureCommand(
    [
      "model does not support reasoning effort",
      "--ref",
      "item-2",
      "--role",
      "implementer",
      "--provider",
      "claude",
      "--now",
      NOW,
      "--ledger",
      tsBox.ledger,
      "--repo",
      tsBox.repo,
    ],
    { ...tsBox.env, env: { ...tsBox.env.env, AGENT_ORCHESTRATION_HARNESS: "t3" } },
  );
  assert.equal(second.status, "handled");
  assert.equal(second.exitCode, 0);
  assert.equal(readRows(tsBox.ledger).length, 1);
  // --dry-run does not create ledger or lockfile.
  const dryBox = makeBox(t);
  const dryRes = runFailureCommand(
    ["ETIMEDOUT connecting", "--ref", "item-dry", "--role", "implementer", "--dry-run", "--now", NOW, "--ledger", dryBox.ledger, "--repo", dryBox.repo],
    dryBox.env,
  );
  assert.equal(dryRes.status, "handled");
  assert.equal(dryRes.exitCode, 0);
  assert.equal(existsSync(dryBox.ledger), false);
  assert.deepEqual(
    readdirSync(dryBox.home).filter((n) => n.includes(".lock")),
    [],
  );
});

await test("known, quota, rate-limit, infra, context-cap, tool, unknown, and stop match Python", (t) => {
  assertMatchesPy(t, ["flaky step", "--ref", "k1", "--role", "implementer", "--known", "flaky=>rerun", "--now", NOW, "--full"]);
  assertMatchesPy(t, ["flaky step", "--ref", "k2", "--role", "implementer", "--known", "bad-no-arrow", "--now", NOW]);
  assertMatchesPy(t, ["quota exceeded; resets in 2 hours", "--ref", "q1", "--role", "implementer", "--now", NOW, "--full"]);
  assertMatchesPy(t, ["quota reached", "--ref", "q2", "--role", "implementer", "--now", NOW]);
  assertMatchesPy(t, ["HTTP 503 bad gateway", "--ref", "i1", "--role", "implementer", "--now", NOW]);
  assertMatchesPy(t, ["context length exceeded", "--ref", "c1", "--role", "implementer", "--now", NOW]);
  assertMatchesPy(t, ["InputValidationError: bad arg", "--ref", "t1", "--role", "implementer", "--now", NOW]);
  assertMatchesPy(t, ["mystery crash", "--ref", "u1", "--role", "implementer", "--now", NOW]);
  // rate-limit branches: plain, retry-after, TPM oversized, repeat, stop.
  const tpmAssets =
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n    tpm_limit: 1000\n";
  assertMatchesPy(t, ["rate limit hit, 10000 tpm", "--ref", "r1", "--role", "implementer", "--provider", "claude", "--now", NOW], { assets: tpmAssets });
  assertMatchesPy(t, ["rate limit tpm exceeded, requested 2000, retry after 15s", "--ref", "r2", "--role", "implementer", "--provider", "claude", "--now", NOW], { assets: tpmAssets });
  assertMatchesPy(t, ["rate limit hit, tpm", "--ref", "r3", "--role", "implementer", "--provider", "claude", "--now", NOW], {
    assets: tpmAssets,
    seed: [{ event: "complete", repo: "sample-repo", ref: "r3", role: "implementer", outcome: "failed", failure_class: "rate-limit" }],
  });
  assertMatchesPy(t, ["rate limit hit, tpm", "--ref", "r4", "--role", "implementer", "--provider", "claude", "--now", NOW], {
    assets: tpmAssets,
    seed: [
      { event: "complete", repo: "sample-repo", ref: "r4", role: "implementer", outcome: "failed", failure_class: "rate-limit" },
      { event: "complete", repo: "sample-repo", ref: "r4", role: "implementer", outcome: "failed", failure_class: "rate-limit" },
    ],
  });
  // Tool 2nd retry + capped variant + ok reset + MAX_RETRIES stop.
  assertMatchesPy(t, ["tool call failed", "--ref", "t2", "--role", "implementer", "--now", NOW], {
    seed: [{ event: "complete", repo: "sample-repo", ref: "t2", role: "implementer", outcome: "failed", failure_class: "tool" }],
  });
  assertMatchesPy(t, ["tool call failed", "--ref", "t3", "--role", "implementer", "--now", NOW], {
    assets: "version: 1\nproviders:\n  - id: claude\n    status: ok\n    max_concurrent: 2\n",
    seed: [{ event: "complete", repo: "sample-repo", ref: "t3", role: "implementer", outcome: "failed", failure_class: "tool" }],
  });
  assertMatchesPy(t, ["mystery crash", "--ref", "u2", "--role", "implementer", "--now", NOW], {
    seed: [
      { event: "complete", repo: "sample-repo", ref: "u2", role: "implementer", outcome: "failed", failure_class: "unknown" },
      { event: "complete", repo: "sample-repo", ref: "u2", role: "implementer", outcome: "failed", failure_class: "unknown" },
    ],
  });
  assertMatchesPy(t, ["mystery crash", "--ref", "u3", "--role", "implementer", "--now", NOW], {
    seed: [
      { event: "complete", repo: "sample-repo", ref: "u3", role: "implementer", outcome: "failed", failure_class: "unknown" },
      { event: "complete", repo: "sample-repo", ref: "u3", role: "implementer", outcome: "failed", failure_class: "unknown" },
      { event: "complete", repo: "sample-repo", ref: "u3", role: "implementer", outcome: "ok" },
    ],
  });
});

await test("unreadable provider, missing role, Repo-name unknown, missing policy note, --now skip", (t) => {
  assertMatchesPy(t, ["mystery crash", "--ref", "p1", "--role", "implementer", "--provider", "claude", "--now", NOW], {
    assets: "version: 1\nproviders:\n  - id: claude\n    groups: bad\n",
  });
  assertMatchesPy(t, ["mystery crash", "--ref", "p2", "--now", NOW]);
  assertMatchesPy(t, ["mystery crash", "--ref", "p3", "--role", "implementer", "--now", NOW], {
    repoName: "unknown",
  });
  // Explicit --repo with no policy file emits note.
  const noPolBox = makeBox(t, { policy: "" });
  const pyBox = makeBox(t, { policy: "" });
  const noPolRes = runFailureCommand(
    ["mystery crash", "--ref", "np1", "--role", "implementer", "--dry-run", "--now", NOW, "--repo", noPolBox.repo, "--ledger", noPolBox.ledger],
    noPolBox.env,
  );
  const pyRes = runPy(pyBox, ["mystery crash", "--ref", "np1", "--role", "implementer", "--dry-run", "--now", NOW, "--repo", pyBox.repo, "--ledger", pyBox.ledger]);
  assert.equal(noPolRes.status, "handled");
  assert.equal(
    noPolRes.stdout.replaceAll(noPolBox.repo, "<REPO>"),
    pyRes.stdout.replaceAll(pyBox.repo, "<REPO>"),
  );
  // --now with no explicit ledger location skips write with note.
  const skipBox = makeBox(t);
  const skipEnv: FailureEnv = {
    ...skipBox.env,
    env: { PATH: process.env.PATH, HOME: skipBox.home, LANG: "C.UTF-8" },
  };
  const skipRes = runFailureCommand(["mystery crash", "--ref", "sk1", "--role", "implementer", "--now", NOW, "--repo", skipBox.repo], skipEnv);
  const skipPy = runPy(
    skipBox,
    ["mystery crash", "--ref", "sk1", "--role", "implementer", "--now", NOW, "--repo", skipBox.repo],
    { AGENT_ORCHESTRATION_ASSETS: "" },
  );
  assert.equal(skipRes.status, "handled");
  assert.equal(skipRes.stdout, skipPy.stdout);
  assert.equal(existsSync(skipBox.ledger), false);
});

await test("defer-before-write emits zero output, no lockfile, unmutated ledger, clean writeGuard", (t) => {
  const cases: { name: string; argv: string[]; assets?: string; policy?: string; ledgerBody?: string }[] = [
    { name: "select", argv: ["boom", "--ref", "d1", "--role", "implementer", "--select", "--available claude:opus"] },
    { name: "catalog", argv: ["boom", "--ref", "d2", "--role", "implementer", "--catalog", "/tmp/cat.yaml"] },
    { name: "bad-now", argv: ["boom", "--ref", "d3", "--role", "implementer", "--now", "yesterday"] },
    { name: "repo-known", argv: ["boom", "--ref", "d4", "--role", "implementer"], policy: "# O\n\n- Repo-name: sample-repo\n- Known failures: foo=>rerun\n" },
    { name: "repo-refusal", argv: ["boom", "--ref", "d5", "--role", "implementer"], policy: "# O\n\n- Repo-name: sample-repo\n- Refusal: retries=2\n" },
    { name: "repo-ledger", argv: ["boom", "--ref", "d6", "--role", "implementer"], policy: "# O\n\n- Repo-name: sample-repo\n- Ledger: friction_default_severity=P2\n" },
    { name: "capped-no-role", argv: ["boom", "--ref", "d7"], assets: "version: 1\nproviders:\n  - id: claude\n    max_concurrent: 2\n" },
    { name: "quota-tz", argv: ["quota exceeded; resets in 1 hour", "--ref", "d8", "--role", "implementer"], assets: "version: 1\npreferences:\n  quota_reset_timezone: UTC\nproviders:\n  - id: claude\n" },
    { name: "corrupt-refusal-ledger", argv: ["finish_reason=policy_block", "--ref", "d9", "--role", "implementer", "--provider", "claude", "--run-id", "run-c"], assets: "version: 1\npreferences:\n  refusal:\n    patterns:\n      '*':\n        - '^policy_block$'\nproviders:\n  - id: claude\n", ledgerBody: "{bad json\n" },
  ];
  for (const c of cases) {
    const box = makeBox(t, { assets: c.assets, policy: c.policy });
    const initial = c.ledgerBody ?? '{"event":"note","ref":"seed"}\n';
    writeFileSync(box.ledger, initial);
    resetWrite();
    const res = runFailureCommand([...c.argv, "--ledger", box.ledger, "--repo", box.repo], box.env);
    assert.equal(res.status, "defer", `${c.name}: expected defer, got ${JSON.stringify(res)}`);
    assert.equal(readFileSync(box.ledger, "utf8"), initial, `${c.name}: ledger mutated`);
    assert.deepEqual(
      readdirSync(box.home).filter((n) => n.includes(".lock")),
      [],
      `${c.name}: lockfile created`,
    );
    assert.equal(writeGuard("failure", ["failure"], res), res, `${c.name}: writeGuard tripped`);
  }
});
