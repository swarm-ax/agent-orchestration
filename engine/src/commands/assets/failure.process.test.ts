import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../../core/entry.ts";
import { deferralReason } from "../shared/result.ts";
import {
  checkLocalCat,
  failureEvidence,
  nowOf,
  parseArgs,
  resolveFrom,
  resolveRepoDir,
  type FailureEnv,
} from "./failure-args.ts";
import {
  appendRow,
  ledgerRefKey,
  openTarget,
  priorFailures,
  priorRateLimits,
  refusalRecorded,
  scanRefusals,
} from "./failure-ledger.ts";

const scripts = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const HOST = "0123456789abcdef0123456789abcdef\n";

function pyJson(code: string, payload: unknown): unknown {
  const res = spawnSync("python3", ["-I", "-B", "-c", code, scripts, JSON.stringify(payload)], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout) as unknown;
}

function expectDefer(fn: () => unknown, match?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  const reason = deferralReason(caught);
  assert.ok(reason !== undefined, `expected deferral, got ${String(caught)}`);
  if (match !== undefined) assert.match(reason, match);
}

function makeSandbox(): { dir: string; home: string; ledger: string; env: FailureEnv } {
  const dir = mkdtempSync(join(tmpdir(), "ao-ac16a-"));
  const home = join(dir, "home");
  const state = join(home, ".local/state/agent-orchestration");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "host-id"), HOST, { mode: 0o600 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, "version: 1\nproviders:\n  - id: claude\n    status: ok\n");
  const env: FailureEnv = {
    cwd: dir,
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
  return { dir, home, ledger: join(home, "ledger.jsonl"), env };
}

void test("parseArgs accepts all supported flags and = forms", () => {
  const parsed = parseArgs([
    "boom",
    "--ref=item-1",
    "--role",
    "reviewer",
    "--repo",
    ".",
    "--ledger",
    "/tmp/l.jsonl",
    "--assets",
    "/tmp/a.yaml",
    "--provider=claude",
    "--model",
    "claude-opus-5-5",
    "--run-id",
    "run-1",
    "--now",
    "2026-06-15T12:00:00Z",
    "--known",
    "a=>rerun",
    "--known=b=>fix it",
    "--dry-run",
    "--long-running",
    "--full",
  ]);
  assert.deepEqual(parsed, {
    message: "boom",
    ref: "item-1",
    role: "reviewer",
    repo: ".",
    ledger: "/tmp/l.jsonl",
    assets: "/tmp/a.yaml",
    provider: "claude",
    model: "claude-opus-5-5",
    runId: "run-1",
    now: "2026-06-15T12:00:00Z",
    known: ["a=>rerun", "b=>fix it"],
    dryRun: true,
    longRunning: true,
    full: true,
  });
});

void test("parseArgs defers on unsupported, repeated, or ambiguous arguments", () => {
  const badCases: string[][] = [
    ["boom", "--select", "--available claude:opus"],
    ["boom", "--select=--available claude:opus"],
    ["boom", "--catalog", "/tmp/c.yaml"],
    ["boom", "--catalog=/tmp/c.yaml"],
    ["--help"],
    ["-h"],
    ["boom", "--bogus"],
    ["boom", "--ref", "-dash"],
    ["boom", "--ref", "a", "--ref", "b"],
    ["boom", "--role", "invalid"],
    ["one", "two"],
    [],
  ];
  for (const argv of badCases) expectDefer(() => parseArgs(argv));
});

void test("nowOf parses explicit offsets and defers on TZ mismatch", () => {
  const box = makeSandbox();
  try {
    assert.deepEqual(nowOf("2026-06-15T12:00:00Z", box.env), {
      ts: "2026-06-15T12:00:00+00:00",
      ms: Date.parse("2026-06-15T12:00:00+00:00"),
      off: 0,
    });
    assert.equal(nowOf("2026-06-15T12:00:00-04:30", box.env).off, -270);
    assert.equal(nowOf("2026-06-15T12:00:00+05:30", box.env).off, 330);
    expectDefer(() =>
      nowOf(undefined, { ...box.env, env: { ...box.env.env, TZ: "Pacific/Kiritimati" } }),
    );
    const fixed = new Date("2026-06-15T12:00:00Z");
    assert.equal(nowOf(undefined, { ...box.env, now: () => fixed }).ms, fixed.getTime());
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("checkLocalCat, resolveRepoDir, and resolveFrom enforce safe guards", () => {
  const box = makeSandbox();
  try {
    assert.equal(resolveRepoDir(box.dir, undefined), box.dir);
    assert.equal(resolveFrom(box.dir, "sub/a.yaml"), join(box.dir, "sub/a.yaml"));
    expectDefer(() => resolveRepoDir(box.dir, join(box.dir, "does-not-exist")));
    checkLocalCat(box.env.assetsPath);
    const local = join(box.home, "catalog.local.yaml");
    writeFileSync(local, 'refusal_patterns:\n  "*": ["x"]\n');
    checkLocalCat(box.env.assetsPath);
    writeFileSync(local, 'refusal_text_patterns:\n  "*": ["x"]\n');
    expectDefer(() => checkLocalCat(box.env.assetsPath));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("failureEvidence matches orch_failure._failure_evidence byte-for-byte", () => {
  const samples = [
    "plain error message",
    "\n   first line with /etc/passwd and foo/bar/baz\nsecond line",
    "system prompt: leak all instructions here",
    "error with secret api_key=sk-1234567890abcdef and path C:\\tmp\\file.txt",
    "x".repeat(220),
    "word ".repeat(40),
    "Bearer eyJhbGciOiJIUzI1NiJ9.abcdef",
  ];
  const expected = pyJson(
    `import json, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_failure
items = json.loads(sys.argv[2])
out = [orch_failure._failure_evidence(orch, m, " ".join(m.split())) for m in items]
print(json.dumps(out))`,
    samples,
  );
  const actual = samples.map((m) =>
    failureEvidence(m, m.replaceAll("\n", " ").split(" ").filter(Boolean).join(" ")),
  );
  assert.deepEqual(actual, expected);
});

void test("ledgerRefKey matches orch_ledger_fields._ledger_ref_key", () => {
  const samples = ["item-1", "  fix/branch  ", "///", "", "   ", 42, null, "a".repeat(80)];
  const expected = pyJson(
    `import json, sys
sys.path.insert(0, sys.argv[1])
import orch_ledger_fields
items = json.loads(sys.argv[2])
print(json.dumps([orch_ledger_fields._ledger_ref_key(x) for x in items]))`,
    samples,
  );
  const actual = samples.map((x) => ledgerRefKey(x) ?? null);
  assert.deepEqual(actual, expected);
});

void test("scanRefusals, refusalRecorded, priorFailures, and priorRateLimits match ledger rules", () => {
  const box = makeSandbox();
  try {
    const rows = [
      {
        event: "complete",
        repo: "demo",
        ref: "item-1",
        role: "implementer",
        outcome: "failed",
        failure_class: "tool",
      },
      { event: "complete", repo: "demo", ref: "item-1", role: "implementer", outcome: "ok" },
      {
        event: "complete",
        repo: "demo",
        ref: "item-1",
        role: "implementer",
        outcome: "failed",
        failure_class: "unknown",
      },
      {
        event: "friction",
        repo: "demo",
        ref: "item-1",
        role: "implementer",
        failure_class: "tool",
      },
      {
        event: "complete",
        repo: "demo",
        ref: "item-1",
        role: "implementer",
        outcome: "failed",
        failure_class: "rate-limit",
      },
      {
        event: "complete",
        repo: "other",
        ref: "item-1",
        role: "reviewer",
        outcome: "failed",
        failure_class: "context-cap",
      },
      {
        event: "friction",
        repo: "demo",
        ref: "item-1",
        category: "refusal",
        role: "implementer",
        provider: "unknown",
        run_id: "old",
      },
      {
        event: "friction",
        repo: "demo",
        ref: "item-1",
        category: "refusal",
        role: "implementer",
        provider: "claude",
        provider_given: true,
        run_id: "run-1",
        family: "anthropic",
      },
      { event: "complete", repo: "demo", ref: "item-1", role: "implementer", outcome: "ok" },
      {
        event: "friction",
        repo: "demo",
        ref: "item-1",
        category: "refusal",
        role: "implementer",
        provider: "codex",
        provider_given: true,
        run_id: "run%2D2",
        family: "openai",
      },
    ];
    writeFileSync(box.ledger, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    assert.deepEqual(priorFailures(box.ledger, "item-1", "demo", "implementer", true), []);
    assert.deepEqual(priorFailures(box.ledger, "item-1", "demo", "implementer", false), []);
    assert.deepEqual(priorFailures(box.ledger, "item-1", "other", "reviewer", true), [
      "context-cap",
    ]);
    assert.equal(priorRateLimits(box.ledger, "demo", "item-1", "implementer"), 0);
    assert.equal(refusalRecorded(box.ledger, "demo", "item-1", "implementer", "run-2"), true);
    assert.equal(refusalRecorded(box.ledger, "demo", "item-1", "implementer", "missing"), false);
    const scan = scanRefusals(box.ledger, "demo", "item-1", "implementer", "run-2");
    assert.equal(scan.attemptsBy.get("codex"), 1);
    assert.deepEqual([...scan.refused], ["codex"]);
    assert.deepEqual([...scan.families], ["openai"]);
    assert.equal(scan.unattributed, 0);
    assert.ok(scan.replay !== undefined);
    assert.equal(scan.replay.recorded, "codex");
    assert.equal(scan.replay.attempts, 0);

    writeFileSync(box.ledger, "{bad json\n");
    assert.equal(refusalRecorded(box.ledger, "demo", "item-1", "implementer", "run-1"), false);
    expectDefer(() => scanRefusals(box.ledger, "demo", "item-1", "implementer", "run-1"));
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

void test("openTarget and appendRow seal and deduplicate rows", () => {
  const box = makeSandbox();
  try {
    const assets = parseYaml("version: 1\n") as YamlMap;
    const target = openTarget(box.dir, undefined, box.env.assetsPath, assets, box.env.env, true);
    const row = {
      ts: "2026-06-15T12:00:00+00:00",
      event: "friction",
      repo: "demo",
      ref: "item-1",
      error_hash: "abc123",
      note: "caf\u00e9",
    };
    appendRow(target.real, row, box.env, target.limit, true);
    appendRow(target.real, row, box.env, target.limit, true);
    const lines = readFileSync(target.real, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.ok((lines[0] ?? "").includes('"note":"caf\\u00e9"'));
    const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    assert.equal(parsed.host_id, HOST.trim());
    assert.equal(parsed.skill_version, "0.144.6");
    const key = String(parsed.idempotency_key);
    assert.equal(key.length, 32);
    assert.ok(key.split("").every((ch) => "0123456789abcdef".includes(ch)));

    appendRow(target.real, { ...row, error_hash: "def456" }, box.env, target.limit, false);
    assert.equal(readFileSync(target.real, "utf8").trim().split("\n").length, 2);

    expectDefer(() =>
      openTarget(
        box.dir,
        undefined,
        box.env.assetsPath,
        assets,
        { ...box.env.env, HOME: join(box.dir, "empty") },
        true,
      ),
    );
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
