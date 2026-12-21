import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { runToolsCli } from "./tools-cli.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-tools-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write: (name: string, contents: string) => {
      const path = join(root, name);
      writeFileSync(path, contents);
      return path;
    },
  };
}

function capture(t: TestContext) {
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  return (command: Parameters<typeof runToolsCli>[0], ...args: string[]) => {
    stdout.mock.resetCalls();
    stderr.mock.resetCalls();
    const status = runToolsCli(command, args);
    return {
      status,
      stdout: stdout.mock.calls.map((call) => call.arguments.join(" ")).join("\n"),
      stderr: stderr.mock.calls.map((call) => call.arguments.join(" ")).join("\n"),
    };
  };
}

void test("rule compiles Markdown cards and filters by harness and branch", (t) => {
  const { root, write } = fixture(t);
  write(
    "cards.md",
    "# Cards\n\n## Topic\nGeneral rule.\n\n## Special\n<!-- orch:card topic=topic harness=engine branch=main -->\nSpecific rule.\n",
  );
  const run = capture(t);
  const result = run(
    "rule",
    "topic",
    "--refs-dir",
    root,
    "--harness",
    "engine",
    "--branch",
    "main",
    "--json",
  );
  assert.equal(result.status, 0, result.stderr);
  const cards = JSON.parse(result.stdout) as { body: string }[];
  assert.equal(cards[0]?.body, "Specific rule.");
  assert.ok(run("rule", "topic", "--refs-dir", root).stdout.includes("General rule."));
  assert.equal(run("rule", "missing", "--refs-dir", root, "--json").stdout, "[]");
});

void test("rule diff-version reads the requested interval and rejects malformed SemVer", (t) => {
  const { write } = fixture(t);
  const changelog = write(
    "changes.md",
    "# Changes\n\n## 1.1.0\n- New rule\n\n## 1.0.0\n- Old rule\n",
  );
  const run = capture(t);
  const result = run("rule", "diff-version", "1.0.0..1.1.0", "--changelog", changelog, "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("New rule"));
  assert.ok(!result.stdout.includes("Old rule"));
  for (const range of ["1.0.0...1.1.0", "1.1.0..1.0.0", "latest", "v1..2.0.0"]) {
    const invalid = run("rule", "diff-version", range, "--changelog", changelog);
    assert.equal(invalid.status, 2);
    assert.ok(invalid.stderr.includes("action: see rule diff-version --help"));
  }
});

function patch(added: string): string {
  return [
    "diff --git a/src/file.ts b/src/file.ts",
    "--- a/src/file.ts",
    "+++ b/src/file.ts",
    "@@ -1 +1,2 @@",
    " const original = 1;",
    "+" + added,
    "",
  ].join("\n");
}

void test("review-pack reports sieve outcomes and attaches a pack with repeated high-risk globs", (t) => {
  const { write } = fixture(t);
  const run = capture(t);
  const clean = write("clean.diff", patch("export const added = 2;"));
  const range = write(
    "range.diff",
    "1:  abc1234 = 1:  def5678 prior change\r\n    @@ range hunk\r\n",
  );
  const result = run(
    "review-pack",
    "--diff",
    clean,
    "--high-risk",
    "other/**",
    "--high-risk",
    "src/**",
    "--range-diff",
    range,
    "--json",
  );
  assert.equal(result.status, 0, result.stderr);
  const { sieve, pack } = JSON.parse(result.stdout) as {
    sieve: { pass: boolean };
    pack: { summary: { highRisk: number }; coverage: { hunks: string[] }[] };
  };
  assert.equal(sieve.pass, true);
  assert.equal(pack.summary.highRisk, 1);
  assert.equal(pack.coverage.length, 1);
  assert.deepEqual(pack.coverage[0]?.hunks, ["@@ range hunk"]);
  const blocked = run(
    "review-pack",
    "--diff",
    write("debug.diff", patch("debugger;")),
    "--sieve-only",
    "--json",
  );
  assert.equal(blocked.status, 1, blocked.stderr);
  const findings = JSON.parse(blocked.stdout) as {
    pass: boolean;
    blockers: { line: number; file: string }[];
  };
  assert.equal(findings.pass, false);
  assert.equal(findings.blockers[0]?.file, "src/file.ts");
  assert.equal(findings.blockers[0].line, 2);
  const empty = run("review-pack", "--diff", write("empty.diff", ""), "--sieve-only", "--json");
  assert.equal(empty.status, 1, empty.stderr);
  assert.ok(empty.stdout.includes("empty-diff"));
});

void test("review-pack handles quoted paths and hunk lines that resemble file headers", (t) => {
  const { write } = fixture(t);
  const run = capture(t);
  const diff = write(
    "quoted.diff",
    [
      'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
      '--- "a/src/caf\\303\\251.ts"',
      '+++ "b/src/caf\\303\\251.ts"',
      "@@ -1 +1,2 @@",
      "--- previous",
      "+++ next",
      "+debugger;",
      "",
    ].join("\n"),
  );
  const result = run("review-pack", "--diff", diff, "--sieve-only", "--json");
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stdout.includes("src/café.ts"));
});

const implParams = {
  ref: "PR-1",
  report: "report.txt",
  base: "origin/main",
  implementer: "claude-opus-5-5",
  available: "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  complexity: "standard",
  risk: "low",
};

void test("pipe prints the validated template order in dry-run and supports batch dry-run", (t) => {
  const { write } = fixture(t);
  const run = capture(t);
  const result = run(
    "pipe",
    "@post-impl",
    "--params",
    JSON.stringify(implParams),
    "--idempotency-key",
    "abc",
    "--max-output-bytes",
    "2048",
    "--dry-run",
    "--json",
  );
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout) as {
    template: string;
    idempotencyKey: string;
    steps: { id: string }[];
  };
  assert.equal(plan.template, "@post-impl");
  assert.equal(plan.idempotencyKey, "abc");
  assert.deepEqual(
    plan.steps.map(({ id }) => id),
    ["handback", "scope", "select"],
  );
  const batchFile = write(
    "batch.jsonl",
    '{"id":"s1","operation":"status"}\n{"id":"s2","operation":"check"}\n',
  );
  const dryBatch = run("pipe", "batch", "--file", batchFile, "--dry-run", "--json");
  assert.equal(dryBatch.status, 0, dryBatch.stderr);
  const batchLines = dryBatch.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { status: string });
  assert.deepEqual(
    batchLines.map((line) => line.status),
    ["dry-run", "dry-run"],
  );
  const badBatch = write("bad.jsonl", "not-json\n");
  assert.equal(run("pipe", "batch", "--file", badBatch, "--dry-run").status, 2);
  for (const [tmpl, params] of [
    ["@post-impl", implParams],
    ["@batch-dispatch", { items: [{ spec: "a.launch.yaml" }] }],
    ["@post-review", { ref: "PR-1", risk: "low", result: "clean" }],
  ] as const) {
    const dry = run("pipe", tmpl, "--dry-run", "--params", JSON.stringify(params), "--json");
    assert.equal(dry.status, 0, dry.stderr);
    assert.equal((JSON.parse(dry.stdout) as { template: string }).template, tmpl);
    const missing = run("pipe", tmpl, "--params", "{}");
    assert.equal(missing.status, 2, missing.stderr);
    assert.ok(missing.stderr.includes(" requires "), missing.stderr);
    const unknown = run("pipe", tmpl, "--dry-run", "--params", '{"bogus":1}');
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.ok(unknown.stderr.includes("action: see pipe --help"));
  }
  const prevKill = process.env.AO_PIPE;
  process.env.AO_PIPE = "0";
  try {
    const killed = run("pipe", "@post-impl");
    assert.equal(killed.status, 2);
    assert.ok(killed.stderr.includes("AO_PIPE=0"));
  } finally {
    if (prevKill === undefined) delete process.env.AO_PIPE;
    else process.env.AO_PIPE = prevKill;
  }
  assert.equal(run("pipe", "@post-impl", "--dry-run", "--max-output-bytes", "2").status, 2);
  const local = write(
    "local.json",
    '{"steps":[{"id":"later","operation":"next","after":["first"]},{"id":"first","operation":"start"}]}',
  );
  const localPlan = run("pipe", local, "--dry-run");
  assert.equal(localPlan.status, 0, localPlan.stderr);
  assert.ok(localPlan.stdout.indexOf("first") < localPlan.stdout.indexOf("later"));
  for (const operation of ["land-check", "--harness t3 land-check", "review-round"]) {
    const step = { id: "x", operation, args: { ref: "PR-1", operation: "merge", land: true } };
    const refused = run("pipe", write("land.json", JSON.stringify({ steps: [step] })), "--dry-run");
    assert.equal(refused.status, 2, `${operation}: ${refused.stderr}`);
    assert.equal(refused.stdout, "");
  }
  for (const invalid of [
    "null",
    '{"steps":[{"id":"x"}]}',
    '{"steps":[{"id":"x","operation":"read","after":"y"}]}',
    '{"steps":[{"id":"x","operation":"read","after":["x"]}]}',
  ]) {
    assert.equal(run("pipe", write("invalid.json", invalid), "--dry-run").status, 2);
  }
});

void test("invalid flags, missing operands and unsafe file inputs exit 2", (t) => {
  const { root, write } = fixture(t);
  const run = capture(t);
  const alias = join(root, "linked.diff");
  symlinkSync(write("target.diff", patch("export const added = 2;")), alias);
  for (const result of [
    run("rule"),
    run("rule", "topic", "--harness"),
    run("rule", "topic", "--unknown"),
    run("rule", "topic", "--max-tokens", "1.5"),
    run("review-pack"),
    run("review-pack", "--base", "deadbee"),
    run("review-pack", "--base", "HEAD", "--head", "deadbee"),
    run("review-pack", "--diff", alias),
    run("review-pack", "--diff", root),
    run("pipe", "--dry-run"),
    run("pipe", "@post-impl", "--dry-run", "--params", "[]"),
  ]) {
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes("action: see"));
  }
});

void test("review-pack rejects an oversized sparse diff before reading it", (t) => {
  const { write } = fixture(t);
  const path = write("oversized.diff", "");
  truncateSync(path, 32 * 1024 * 1024 + 1);
  const result = capture(t)("review-pack", "--diff", path, "--sieve-only");
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes("--diff"));
  assert.ok(result.stderr.includes("exceeds the 32 MiB limit"));
});
