import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  flags,
  identity,
  lines,
  NOW,
  pull,
  ref,
  root,
  rounds,
  runCases,
  sandbox,
  shasOf,
  type Case,
  type Checkout,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

// Route | Answered | Deferred | Never
// Flags | Claim named turn and record check (including partial evidence) | Missing or unsupported turn | Read observation JSON
// File + named turn | Claim named turn, or refuse conflicting plain turn | Encoded or malformed turn | Bind a select receipt
// Partial claim | Append claim and check | Unmodeled history, mismatch, or absent claim locks | Update gate, store a verified turn, or print success
// Receipt and inferred turn | Existing routes | Partial bound receipt stays with Python | Use direct claim semantics
const range = shasOf();
const cap = {
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  ...range,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
};

const argv = (over: Record<string, string | null> = {}): string[] => [
  ...flags({
    "--selection": null,
    "--expected": "claude:claude-opus-5-5@high",
    "--role": "reviewer",
    "--harness": "t3",
    "--base": range.base,
    "--head": range.head,
    "--effort": null,
    ...over,
  }),
  "--final-review",
];

const fileArgs = argv({
  "--provider": null,
  "--model": null,
  "--service-tier": null,
  "--observed": "observed.json",
});

const writeObservation = ({ work }: Checkout, over: Fields = {}) =>
  writeFileSync(
    join(work, "observed.json"),
    JSON.stringify({
      provider: "claude",
      model: "claude-opus-5-5",
      service_tier: "default",
      ...over,
    }),
  );

const claimLocks = {
  "ledger.jsonl.gates.json.lock.sqlite": "",
  "ledger.jsonl.reviews.lock.sqlite": "",
  "ledger.jsonl.write.lock.sqlite": "",
};
const fixture = (spec: Case): Case => ({
  args: argv(),
  env: { AO_LEDGER_CACHE: "0", AO_OFFLINE: "1", GIT_ALLOW_PROTOCOL: "" },
  files: { "ledger.jsonl.gates.json": "{}", ...claimLocks },
  ledger: lines(...rounds(3), cap),
  ...spec,
  prepare(repo) {
    for (const file of Object.keys(claimLocks)) {
      if (spec.files === undefined || Object.hasOwn(spec.files, file))
        chmodSync(join(repo.work, "../home", file), 0o600);
    }
    (spec.prepare ?? pull)(repo);
  },
});

const observed = (name: string, over: Fields = {}, spec: Partial<Case> = {}): Case =>
  fixture({
    name,
    args: fileArgs,
    prepare(repo) {
      pull(repo);
      writeObservation(repo, over);
    },
    ...spec,
  });

const partial = fixture({ name: "explicit final turn with partial flags" });
const cases = [
  partial,
  fixture({ name: "explicit final turn with complete flags", args: argv({ "--effort": "high" }) }),
  fixture({
    name: "explicit final turn without evidence",
    args: argv({
      "--provider": null,
      "--model": null,
      "--service-tier": null,
    }),
  }),
  observed("partial file without an observed turn"),
  observed("partial file with the same turn", { childRunId: "run-1", childThreadId: "worker" }),
  observed(
    "different plain observed turn refuses the claim",
    { childRunId: "other" },
    {
      oracleExitCode: 1,
      oracleOutput: pythonRegex(
        String.raw`\Aaction: use an observation for the recorded worker and run or pass --worker-run=other\n\Z`,
      ),
    },
  ),
  fixture({
    name: "no explicit or observed turn",
    args: argv({ "--worker-run": null }),
    defers: true,
  }),
  fixture({
    name: "invalid explicit turn",
    args: argv({ "--worker-run": "bad turn" }),
    defers: true,
    refused: true,
  }),
  fixture({
    name: "uninitialized claim locks defer before creating them",
    files: { "ledger.jsonl.gates.json": "{}" },
    defers: true,
    oracleExitCode: 0,
  }),
  fixture({
    name: "encoded explicit turn",
    args: argv({ "--worker-run": "turn%3A1" }),
    defers: true,
  }),
  observed("encoded observed turn", { childRunId: "run%2D1" }, { defers: true }),
  fixture({
    name: "mismatching effort with explicit final turn",
    args: argv({ "--effort": "low" }),
    defers: true,
    refused: true,
  }),
];
await runCases(cases);

const competeAtOracleLock = `
import json, subprocess, sys
from pathlib import Path
cli, competitor, *args = sys.argv[1:]
sys.path.insert(0, str(Path(cli).parent))
import orch
lock = orch._reviews_lock
entered = False
def with_competitor(*args, **kwargs):
    global entered
    assert not entered
    entered = True
    outcome = subprocess.run([sys.executable, cli, "dispatch-check", *json.loads(competitor)],
                             capture_output=True, text=True, check=True)
    assert outcome.stderr == "" and outcome.stdout.startswith("dispatch-check: unverified (effort)")
    return lock(*args, **kwargs)
orch._reviews_lock = with_competitor
status = orch.main(["dispatch-check", *args])
assert entered
sys.exit(status)
`;

void test("a second writer claims the explicit turn before the native lock", () => {
  const dir = mkdtempSync("/tmp/dispatch-explicit-turn-");
  try {
    const [native, oracle] = ["native", "oracle"].map((side) => {
      const base = join(dir, side);
      mkdirSync(base);
      return sandbox(partial, base);
    });
    assert.ok(native && oracle);
    const args = argv();
    const other = argv({ "--worker-run": "other" });
    const compete = (box: typeof native) => {
      const { status, stdout, stderr } = box.python(other);
      assert.equal(status, 0, stdout + stderr);
      return box.state();
    };
    let afterEvent: ReturnType<Sandbox["state"]> | undefined;
    const actual = guardDefer(["dispatch-check", ...args], () =>
      runDispatchCheck(
        args,
        {
          cwd: native.cwd,
          repoRoot: native.work,
          env: native.env,
          assetsPath: native.env.AGENT_ORCHESTRATION_ASSETS,
        },
        {
          beforeLock() {
            assert.equal(afterEvent, undefined);
            afterEvent = compete(native);
          },
        },
      ),
    );
    assert.equal(actual.status, "defer");
    assert.deepEqual(native.state(), afterEvent);
    const fallback = native.python(args);
    // Both original calls reach the same competing write just before their reviews lock.
    const cli = join(root, "skills/agent-orchestration/scripts/orch.py");
    const expected = spawnSync(
      "python3",
      ["-c", competeAtOracleLock, cli, JSON.stringify(other), ...args],
      {
        cwd: oracle.cwd,
        env: oracle.env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.deepEqual(
      [fallback.status, fallback.stdout, fallback.stderr],
      [expected.status, expected.stdout, expected.stderr],
    );
    assert.deepEqual(native.state(), oracle.state());
    assert.equal(native.state()["home/ledger.jsonl.gates.json"], "{}");
    assert.equal(native.state()["home/ledger.jsonl"]?.includes('"event":"select"'), false);
    assert.equal(native.state()["home/ledger.jsonl"]?.includes(NOW), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("removing the observation at the lock invalidates the explicit final claim", () => {
  const dir = mkdtempSync("/tmp/dispatch-final-removed-");
  try {
    const spec = observed("removed at the lock");
    const [native, oracle] = ["native", "oracle"].map((side) => {
      const base = join(dir, side);
      mkdirSync(base);
      return sandbox(spec, base);
    });
    assert.ok(native && oracle);
    const remove = (box: Sandbox) => rmSync(join(box.work, "observed.json"));
    remove(oracle);
    const expected = oracle.python(fileArgs);
    assert.equal(expected.status, 1, expected.stdout + expected.stderr);
    assert.equal(
      expected.stdout,
      "action: pass a readable JSON object with --observed FILE or --observed -\n",
    );
    const actual = runDispatchCheck(
      fileArgs,
      {
        cwd: native.cwd,
        repoRoot: native.work,
        env: native.env,
        assetsPath: native.env.AGENT_ORCHESTRATION_ASSETS,
      },
      { insideLock: () => remove(native) },
    );
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: expected.status,
      stdout: expected.stdout,
      stderr: expected.stderr,
    });
    assert.deepEqual(native.state(), oracle.state());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
