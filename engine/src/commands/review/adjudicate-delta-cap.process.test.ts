// Autonomous (AO_ALLOW_PYTHON=0) and Python-differential parity tests for --adjudicate and
// delta_blocks_cap_landing (O18-4).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { deltaBlocksCapLanding } from "./new-round.ts";
import { runReviewRoundCommand } from "./review-round-cli.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ORCH = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const SCRIPTS = join(REPO_ROOT, "skills/agent-orchestration/scripts");
const NOW = "2026-12-29T12:00:00Z";
const ROOT = mkdtempSync(join(tmpdir(), "ao-o18-4-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeFixture(name: string, maxRounds = 3) {
  const dir = mkdtempSync(join(ROOT, `${name}-`));
  const repo = join(dir, "repo");
  const home = join(dir, "home");
  const cfg = join(home, ".config/agent-orchestration");
  const assets = join(cfg, "assets.yaml");
  const catalog = join(dir, "catalog.yaml");
  const tsLedger = join(dir, "ts.jsonl");
  const pyLedger = join(dir, "py.jsonl");
  const report = join(dir, "report.txt");
  execFileSync("mkdir", ["-p", repo, cfg]);
  writeFileSync(
    catalog,
    [
      "models:",
      "  - id: engine-a",
      "    family: family-a",
      "    providers:",
      "      pool-a:",
      "        efforts: [high]",
      "  - id: engine-b",
      "    family: family-b",
      "    providers:",
      "      pool-b:",
      "        efforts: [high]",
      "",
    ].join("\n"),
  );
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
  writeFileSync(join(repo, "app.ts"), "export const ok = true;\nexport function guard_fn() {}\n");
  git(repo, "add", "AGENTS.md", "app.ts");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "app.ts"), "export const ok = false;\nexport function guard_fn() {}\n");
  git(repo, "add", "app.ts");
  git(repo, "commit", "-qm", "head");
  const head = git(repo, "rev-parse", "HEAD");
  writeFileSync(
    assets,
    `preferences:\n  evidence_store:\n    enabled: false\n  review:\n    max_rounds: ${maxRounds}\n`,
  );
  writeFileSync(tsLedger, "");
  writeFileSync(pyLedger, "");
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    AO_HOST_ID: "host-o18-4",
    AO_ALLOW_PYTHON: "0",
    AO_NO_DAEMON: "1",
  };
  return { dir, repo, home, assets, catalog, tsLedger, pyLedger, report, base, head, env };
}

const SPEC = {
  finding_id: "F1",
  original_class: "security",
  adjudicated_class: "accepted-risk",
  reason_code: "unreachable_guard",
  evidence_ref: "app.ts:2",
  note: "Guard rejects untrusted input",
};

function runTs(fx: ReturnType<typeof makeFixture>, args: string[]) {
  return runReviewRoundCommand(
    [
      ...args,
      "--repo-dir",
      fx.repo,
      "--assets",
      fx.assets,
      "--catalog",
      fx.catalog,
      "--ledger",
      fx.tsLedger,
      "--now",
      NOW,
    ],
    { cwd: fx.repo, env: fx.env, home: fx.home },
  );
}

function runPy(fx: ReturnType<typeof makeFixture>, args: string[]) {
  const full = [
    ORCH,
    "review-round",
    ...args,
    "--repo-dir",
    fx.repo,
    "--assets",
    fx.assets,
    "--catalog",
    fx.catalog,
    "--ledger",
    fx.pyLedger,
    "--now",
    NOW,
  ];
  try {
    const stdout = execFileSync("python3", full, {
      cwd: fx.repo,
      encoding: "utf8",
      env: { ...fx.env, AO_ALLOW_PYTHON: "1", AO_ENGINE: "python" },
    });
    return { exitCode: 0, stdout };
  } catch (error) {
    const e = error as { status?: number; stdout?: string };
    return { exitCode: e.status ?? 1, stdout: e.stdout ?? "" };
  }
}

function stripTransient(path: string, dropPaths = false): unknown[] {
  const raw = readFileSync(path, "utf8").trim();
  if (raw === "") return [];
  return raw.split("\n").map((line) => {
    const obj = JSON.parse(line) as Record<string, unknown>;
    delete obj.idempotency_key;
    delete obj.skill_version;
    // TS-only #2978 finding-paths metadata is not emitted by Python.
    if (dropPaths && obj.event === "review-round" && Array.isArray(obj.paths)) delete obj.paths;
    return obj;
  });
}

function assertParity(fx: ReturnType<typeof makeFixture>, args: string[], expectedRc: number) {
  const ts = runTs(fx, args);
  const py = runPy(fx, args);
  assert.equal(ts.status, "handled", `expected native handled, got ${JSON.stringify(ts)}`);
  assert.equal(ts.exitCode, expectedRc, ts.stdout);
  assert.equal(py.exitCode, expectedRc, py.stdout);
  assert.equal(ts.stdout.replaceAll(fx.tsLedger, "<L>"), py.stdout.replaceAll(fx.pyLedger, "<L>"));
  assert.deepEqual(stripTransient(fx.tsLedger, true), stripTransient(fx.pyLedger));
  return ts;
}

void test("review-round --from-report --adjudicate downgrades blocking finding to nonblocking with Python parity", () => {
  const fx = makeFixture("valid-adj");
  writeFileSync(fx.report, "VERDICT: findings\nFINDINGS: security=1\nITEMS: F1:security\n");
  const args = [
    "--ref",
    "feat-10",
    "--run-id",
    "rev-1",
    "--from-report",
    fx.report,
    "--evidence",
    "checks:green",
    "--implementer",
    "engine-a",
    "--reviewer",
    "pool-b:engine-b@high",
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--adjudicate",
    JSON.stringify(SPEC),
  ];
  const res = assertParity(fx, args, 0);
  assert.ok(res.stdout.includes("add 1 line(s) to Accepted risk"), res.stdout);
  const rows = stripTransient(fx.tsLedger) as Record<string, unknown>[];
  assert.equal(rows.length, 2);
  const [ev, rnd] = rows;
  assert.ok(ev !== undefined && rnd !== undefined);
  assert.equal(ev.event, "ReviewFindingAdjudicated");
  assert.equal(rnd.event, "review-round");
  assert.ok(Array.isArray(rnd.adjudication_ids) && rnd.adjudication_ids.length === 1);
  assert.equal(Object.hasOwn(rnd, "_adjudications"), false);
});

void test("review-round --adjudicate partial downgrade keeps blocking outcome and records adjudication_ids", () => {
  const fx = makeFixture("partial-adj");
  writeFileSync(
    fx.report,
    "VERDICT: findings\nFINDINGS: security=2\nITEMS: F1:security F2:security\n",
  );
  const args = [
    "--ref",
    "feat-11",
    "--run-id",
    "rev-1",
    "--from-report",
    fx.report,
    "--evidence",
    "checks:green",
    "--implementer",
    "engine-a",
    "--reviewer",
    "pool-b:engine-b@high",
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--adjudicate",
    JSON.stringify(SPEC),
  ];
  const res = assertParity(fx, args, 0);
  assert.ok(res.stdout.includes("fix the findings"), res.stdout);
});

void test("review-round --adjudicate errors (malformed JSON, unknown ID, missing --from-report) match Python", () => {
  const fx = makeFixture("err-adj");
  writeFileSync(fx.report, "VERDICT: findings\nFINDINGS: security=1\nITEMS: F1:security\n");
  const baseArgs = [
    "--ref",
    "feat-12",
    "--evidence",
    "checks:green",
    "--implementer",
    "engine-a",
    "--reviewer",
    "pool-b:engine-b@high",
    "--base",
    fx.base,
    "--head",
    fx.head,
  ];
  assertParity(
    fx,
    [...baseArgs, "--run-id", "r-bad-json", "--from-report", fx.report, "--adjudicate", "{bad"],
    1,
  );
  assertParity(
    fx,
    [
      ...baseArgs,
      "--run-id",
      "r-bad-id",
      "--from-report",
      fx.report,
      "--adjudicate",
      JSON.stringify({ ...SPEC, finding_id: "F9" }),
    ],
    1,
  );
  assertParity(
    fx,
    [
      ...baseArgs,
      "--run-id",
      "r-no-report",
      "--result",
      "findings",
      "--finding-class",
      "security=1",
      "--adjudicate",
      JSON.stringify(SPEC),
    ],
    1,
  );
});

void test("review-round --adjudicate enforces hard limit across rounds natively (AO_ALLOW_PYTHON=0)", () => {
  const fx = makeFixture("limit-across");
  writeFileSync(
    fx.report,
    "VERDICT: findings\nFINDINGS: security=2\nITEMS: F1:security F2:security\n",
  );
  const common = [
    "--ref",
    "feat-limit",
    "--evidence",
    "checks:green",
    "--implementer",
    "engine-a",
    "--reviewer",
    "pool-b:engine-b@high",
    "--base",
    fx.base,
    "--head",
    fx.head,
  ];
  assertParity(
    fx,
    [
      ...common,
      "--run-id",
      "r1",
      "--from-report",
      fx.report,
      "--adjudicate",
      JSON.stringify([SPEC, { ...SPEC, finding_id: "F2" }]),
    ],
    0,
  );
  // Strip patch_id from round 1 on both ledgers so round 2 tests cross-round adjudication history
  // directly rather than hitting the out-of-scope patch-version-comparison defer.
  for (const path of [fx.tsLedger, fx.pyLedger]) {
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const obj = JSON.parse(line) as Record<string, unknown>;
        delete obj.patch_id;
        return JSON.stringify(obj);
      });
    writeFileSync(path, `${lines.join("\n")}\n`);
  }
  writeFileSync(fx.report, "VERDICT: findings\nFINDINGS: security=1\nITEMS: F1:security\n");
  const second = assertParity(
    fx,
    [...common, "--run-id", "r2", "--from-report", fx.report, "--adjudicate", JSON.stringify(SPEC)],
    1,
  );
  assert.ok(second.stdout.includes("hard adjudication limit 2 reached"), second.stdout);
});

void test("deltaBlocksCapLanding matches orch_review_carb.delta_blocks_cap_landing byte-for-byte", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const C = "c".repeat(40);
  const full = { base: A, head: B, dirty: false, result: "clean", role: "reviewer" };
  const delta = {
    base: A,
    head: C,
    delta_from: B,
    dirty: false,
    result: "clean",
    role: "reviewer",
  };
  const cases = [
    { name: "non-delta", last: full, rounds: [full], observed: [A, B] },
    { name: "delta-only-blocks", last: delta, rounds: [delta], observed: [A, C] },
    { name: "full-plus-delta-allows", last: delta, rounds: [full, delta], observed: [A, C] },
    {
      name: "impl-predecessor-blocks",
      last: delta,
      rounds: [{ ...full, role: "implementer" }, delta],
      observed: [A, C],
    },
    {
      name: "dirty-delta-blocks",
      last: { ...delta, dirty: true },
      rounds: [full, delta],
      observed: [A, C],
    },
    {
      name: "findings-delta-blocks",
      last: { ...delta, result: "findings" },
      rounds: [full, delta],
      observed: [A, C],
    },
    { name: "missing-observed-blocks", last: delta, rounds: [full, delta], observed: ["", C] },
  ];
  const pyOut = execFileSync(
    "python3",
    [
      "-c",
      `import json, sys; sys.path.insert(0, ${JSON.stringify(SCRIPTS)}); import orch, orch_review_carb as carb; ` +
        `cases = json.loads(sys.argv[1]); ` +
        `print(json.dumps([carb.delta_blocks_cap_landing(orch, c["last"], c["rounds"], tuple(c["observed"])) for c in cases]))`,
      JSON.stringify(cases),
    ],
    { encoding: "utf8" },
  );
  const expected = JSON.parse(pyOut) as boolean[];
  const actual = cases.map((c) =>
    deltaBlocksCapLanding(c.last, c.rounds, c.observed as [string, string]),
  );
  assert.deepEqual(actual, expected);
});
