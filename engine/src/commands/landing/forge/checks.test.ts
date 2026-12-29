// Check evidence (cases.md F3, Q16, Q23): `_normalize_checks` statuses, names and merges, and
// what `github_check_evidence` asks gh and answers for each outcome.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome, ExecRequest } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import {
  githubCheckEvidence,
  normalizeChecks,
  pyJsonLoads,
  PyKeyError,
  PyTypeError,
  PyValueError,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { GhContext, Launch } from "./entry.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
// gh runs from PATH (gh.test.ts covers the PATH search).
const probe = (): Launch => "runs";
const plain = () => true;
const env = { PATH: "/bin" };
const read = (value: unknown) => pyJsonLoads(JSON.stringify(value));
const normalized = (runs: unknown, require = false) => normalizeChecks(read(runs), require);
const thrown = (action: () => unknown): Error => {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof Error);
    return error;
  }
  return assert.fail("expected a throw");
};

void test("each conclusion or state maps to Python's _CHECK_STATUS", () => {
  const table = [
    ["SUCCESS", "passed"],
    ["NEUTRAL", "skipped"],
    ["SKIPPED", "skipped"],
    ["EXPECTED", "pending"],
    ["PENDING", "pending"],
    ["", "pending"],
    [null, "pending"],
    ["ACTION_REQUIRED", "failed"],
    ["CANCELLED", "failed"],
    ["ERROR", "failed"],
    ["FAILURE", "failed"],
    ["STALE", "failed"],
    ["STARTUP_FAILURE", "failed"],
    ["TIMED_OUT", "failed"],
  ];
  for (const [conclusion, status] of table) {
    assert.deepEqual(normalized([{ name: "c", conclusion }]), [{ name: "c", status }]);
    assert.deepEqual(normalized([{ context: "s", state: conclusion }]), [{ name: "s", status }]);
  }
  assert.deepEqual(normalized([{ name: "absent" }]), [{ name: "absent", status: "pending" }]);
  const keys = [
    ["BOGUS", "'BOGUS'"],
    ["success", "'success'"],
    ["—", "'—'"],
    [1, "1"],
    [true, "True"],
    [1.5, "1.5"],
  ];
  for (const [conclusion, repr] of keys) {
    const error = thrown(() => normalized([{ name: "c", conclusion }]));
    assert.ok(error instanceof PyKeyError);
    assert.equal(error.message, repr);
  }
  for (const conclusion of [[], {}])
    assert.ok(thrown(() => normalized([{ name: "c", conclusion }])) instanceof PyTypeError);
  assert.throws(() => normalized([{ name: "c", conclusion: "\u00e9" }]), Defer);
});

void test("a falsy name reads the context and the state; bad names and entries raise", () => {
  for (const name of ["", 0, false, null, []])
    assert.deepEqual(
      normalized([{ name, context: "s", conclusion: "FAILURE", state: "SUCCESS" }]),
      [{ name: "s", status: "passed" }],
    );
  const names = [5, " ", "\t", "\u3000", "a\0", "x\u2028", "\u200b", undefined];
  for (const name of names) {
    const error = thrown(() => normalized([{ name, conclusion: "SUCCESS" }]));
    assert.ok(error instanceof PyValueError);
    assert.equal(error.message, "invalid check name");
  }
  assert.deepEqual(normalized([{ name: " a\u2014b ", conclusion: "SUCCESS" }]), [
    { name: " a\u2014b ", status: "passed" },
  ]);
  assert.deepEqual(normalized([{ name: "\u00e9 \u0421\u0431", conclusion: "SUCCESS" }]), [
    { name: "\u00e9 \u0421\u0431", status: "passed" },
  ]);
  // Python's Unicode version decides U+0558, assigned in 18.0 (#1737 R1).
  assert.throws(() => normalized([{ name: "\u0558" }]), Defer);
  for (const entry of ["x", 5, null, []])
    assert.equal(thrown(() => normalized([entry])).message, "invalid check entry");
  for (const runs of [null, {}, "x"]) {
    const error = thrown(() => normalized(runs));
    assert.ok(error instanceof PyTypeError);
    assert.equal(error.message, "expected a GitHub check list");
  }
});

void test("repeated names keep the worst status and merge required; output is sorted", () => {
  const run = (conclusion: string, isRequired?: unknown) => ({
    name: "c",
    conclusion,
    ...(isRequired === undefined ? {} : { isRequired }),
  });
  assert.deepEqual(normalized([run("FAILURE"), run("SUCCESS")]), [{ name: "c", status: "failed" }]);
  assert.deepEqual(normalized([run("SKIPPED"), run("PENDING")]), [
    { name: "c", status: "pending" },
  ]);
  assert.deepEqual(normalized([run("PENDING"), run("SKIPPED")]), [
    { name: "c", status: "pending" },
  ]);
  assert.deepEqual(normalized([run("SUCCESS"), run("NEUTRAL")]), [
    { name: "c", status: "skipped" },
  ]);
  const merged = (first: unknown, second: unknown) =>
    normalized([run("SUCCESS", first), run("SUCCESS", second)])[0]?.required;
  const pairs = [
    [true, false, true],
    [false, true, true],
    [true, undefined, true],
    [undefined, true, true],
    [false, false, false],
    [false, undefined, undefined],
    [undefined, false, undefined],
    [false, 1, undefined],
    [undefined, undefined, undefined],
  ];
  for (const [first, second, required] of pairs)
    assert.equal(merged(first, second), required, `${first} ${second}`);
  assert.deepEqual(normalized([run("SUCCESS", 1)]), [{ name: "c", status: "passed" }]);
  assert.deepEqual(normalized([run("SUCCESS", false)]), [
    { name: "c", status: "passed", required: false },
  ]);
  const sorted = normalized(["lint", "CI", "build", "_x"].map((name) => ({ name })));
  assert.deepEqual(
    sorted.map((check) => check.name),
    ["CI", "_x", "build", "lint"],
  );
});

void test("require_is_required holds on a check without a boolean isRequired", () => {
  for (const isRequired of [undefined, null, 1, "true"]) {
    const error = thrown(() => normalized([{ name: "c", isRequired }], true));
    assert.ok(error instanceof UnknownRequiredChecks);
    assert.equal(
      error.message,
      "GitHub required checks are unknown: check is missing boolean isRequired",
    );
  }
  assert.deepEqual(normalized([{ name: "c", isRequired: true }], true), [
    { name: "c", status: "pending", required: true },
  ]);
});

/** A context whose `Exec` answers once and records the request. */
function evidence(outcome: ExecOutcome | undefined, now = 0, deadline?: number) {
  const seen: ExecRequest[] = [];
  let reads = 0;
  const exec: Exec = (request) => {
    seen.push(request);
    assert.ok(outcome, "unexpected gh run");
    return outcome;
  };
  const clock = {
    monotonic: () => {
      reads++;
      return now;
    },
  };
  const ctx: GhContext = { exec, clock, probe, plain, cwd: "/repo", env: { PATH: "/bin" } };
  const item = { itemId: "7", repo: "github.com/o/r" };
  return { result: githubCheckEvidence(ctx, item, HEAD, deadline), seen, reads };
}
const answer = (stdout: string, status = 0) =>
  ({
    kind: "exit",
    status,
    stdout: new TextEncoder().encode(stdout),
    stderr: new Uint8Array(),
  }) as const;
const rollup = (value: unknown) => answer(JSON.stringify(value));

void test("github_check_evidence reads the head's rollup with prompts off", () => {
  const runs = [{ __typename: "CheckRun", name: "CI", conclusion: "SUCCESS", status: "COMPLETED" }];
  const { result, seen, reads } = evidence(rollup({ headRefOid: HEAD, statusCheckRollup: runs }));
  assert.deepEqual(result, [[{ name: "CI", status: "passed" }], null]);
  assert.deepEqual(seen[0]?.args, [
    "pr",
    "view",
    "7",
    "--repo",
    "github.com/o/r",
    "--json",
    "headRefOid,statusCheckRollup",
  ]);
  assert.deepEqual(seen[0].env, { PATH: "/bin", GH_PROMPT_DISABLED: "1" });
  assert.equal(seen[0].timeoutMs, 15_000);
  assert.equal(reads, 0);
  const timed = (now: number) => evidence({ kind: "timeout" }, now, 100);
  assert.deepEqual(timed(98.5).result, [[], "gh timed out after 1.5 seconds"]);
  assert.equal(timed(98.5).seen[0]?.timeoutMs, 1500);
  assert.deepEqual(timed(70).result, [[], "gh timed out after 15 seconds"]);
  assert.deepEqual(timed(85).result, [[], "gh timed out after 15.0 seconds"]);
  assert.deepEqual(evidence({ kind: "timeout" }).result, [[], "gh timed out after 15 seconds"]);
  for (const late of [timed(100), timed(120), evidence({ kind: "timeout" }, 5, 0)]) {
    assert.deepEqual(late.result, [[], "gh timed out after 0 seconds"]);
    assert.equal(late.seen.length, 0);
  }
});

void test("github_check_evidence names each failure without raising", () => {
  const reason = (outcome: ExecOutcome) => evidence(outcome).result;
  assert.deepEqual(reason(answer("{}", 4)), [[], "gh exit 4"]);
  assert.deepEqual(reason({ kind: "error", message: "spawnSync gh ENOENT" }), [
    [],
    "cannot run gh: No such file or directory",
  ]);
  for (const head of [HEAD.toUpperCase(), "abc", 5, null, `${HEAD}\n`])
    assert.deepEqual(reason(rollup({ headRefOid: head, statusCheckRollup: [] })), [
      [],
      "invalid PR head",
    ]);
  const other = "f".repeat(64);
  assert.deepEqual(reason(rollup({ headRefOid: other, statusCheckRollup: [] })), [
    [],
    `stale head ${other}`,
  ]);
  const fresh: Exec = () => rollup({ headRefOid: HEAD, statusCheckRollup: [] });
  const upper: GhContext = {
    exec: fresh,
    clock: { monotonic: () => 0 },
    probe,
    plain,
    cwd: "/repo",
    env,
  };
  const item = { itemId: "7", repo: "github.com/o/r" };
  const asked = githubCheckEvidence(upper, item, HEAD.toUpperCase());
  assert.deepEqual(asked, [[], `stale head ${HEAD}`]);
  const invalid = [
    answer("{"),
    answer('{"headRefOid":"x","headRefOid":"y"}'),
    answer("[]"),
    answer('{"a":1}', 0),
    rollup({ headRefOid: HEAD }),
    rollup({ headRefOid: HEAD, statusCheckRollup: null }),
    rollup({ headRefOid: HEAD, statusCheckRollup: [{ name: "c", conclusion: "BOGUS" }] }),
    rollup({ headRefOid: HEAD, statusCheckRollup: [{ name: "c", conclusion: [] }] }),
    rollup({ headRefOid: HEAD, statusCheckRollup: ["x"] }),
    { kind: "exit", status: 0, stdout: Uint8Array.from([0xff]), stderr: new Uint8Array() },
  ] as const;
  for (const outcome of invalid)
    assert.deepEqual(reason(outcome), [[], "invalid gh check response"]);
  const exec: Exec = () => assert.fail("a NUL argument never reaches gh");
  const ctx: GhContext = { exec, clock: { monotonic: () => 0 }, probe, plain, cwd: "/repo", env };
  const nul = githubCheckEvidence(ctx, { itemId: "7\0", repo: "github.com/o/r" }, HEAD);
  assert.deepEqual(nul, [[], "invalid gh check response"]);
  // Python reports `cannot run gh: Exec format error`; a run the port cannot match defers.
  const unsure: GhContext = { ...ctx, env, probe: () => "unsure" };
  assert.throws(
    () => githubCheckEvidence(unsure, { itemId: "7", repo: "github.com/o/r" }, HEAD),
    Defer,
  );
});

void test("github_check_evidence reads a rollup with ints past 2**53 (B6m)", () => {
  const stdout = `{"headRefOid": "${HEAD}", "statusCheckRollup": [{"__typename": "CheckRun", "name": "CI", "conclusion": "SUCCESS", "databaseId": 12345678901234567890}]}`;
  assert.deepEqual(evidence(answer(stdout)).result, [[{ name: "CI", status: "passed" }], null]);
});
