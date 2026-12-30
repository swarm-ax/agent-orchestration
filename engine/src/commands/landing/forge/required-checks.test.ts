// Required checks an adapter reports in the forge range and the holds they raise before a queue
// step (cases.md F1.20-F1.23), and the manual `gh pr checks` route.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import {
  adapterRequiredChecks,
  checkAdapterPending,
  FailedRequiredChecks,
  githubCheckEvidence,
  manualCheckRoute,
  passedGithubChecks,
  PendingRequiredChecks,
  pyJsonLoads,
  PyKeyError,
} from "./entry.ts";
import type { GhContext, PyObject } from "./entry.ts";

const range = (value: unknown): PyObject => pyJsonLoads(JSON.stringify(value)) as PyObject;
const check = (name: unknown, status: unknown, required: unknown = true) => ({
  name,
  status,
  required,
});

void test("adapter_required_checks keeps required, named, printable checks by status", () => {
  const current = range({
    head: "abc",
    checks: [
      check("lint", "PENDING"),
      check("CI", "pending"),
      check("CI", "Pending"),
      check("build", "timed_out"),
      check("deploy", "Failure"),
      check("docs", "cancelled"),
      check("e2e", "error"),
      check("ok", "success"),
      check("optional", "pending", false),
      check("truthy", "pending", "true"),
      check("one", "pending", 1),
      check("  ", "pending"),
      check(5, "pending"),
      check("tab\there", "pending"),
      check("x\u2028", "failed"),
      check("status", 3),
      "not a check",
      { name: "no status", required: true },
    ],
  });
  assert.deepEqual(adapterRequiredChecks(current), [
    ["CI", "lint"],
    ["build", "deploy", "docs", "e2e"],
  ]);
  for (const checks of [undefined, "x", null, {}])
    assert.deepEqual(adapterRequiredChecks(range({ head: "abc", checks })), [[], []]);
});

void test("a non-ASCII status is no status; names read the engine's tables but unstable code points (B6l, #1737 R1)", () => {
  // Only ß ſ ẞ K ﬀ-ﬆ casefold into ASCII, and no status holds what they give.
  const statuses = [
    "pend\u0130ng",
    "PÉNDING",
    "fa\u0131led",
    "\u017fuccess",
    "\ufb01led",
    "\u212a",
  ];
  const odd = range({ checks: statuses.map((status) => check("CI", status)) });
  assert.deepEqual(adapterRequiredChecks(odd), [[], []]);
  const latin = range({
    checks: [
      check("Compilación", "pending"),
      check("e\u0301", "FAILED"),
      check("\u00a1\u036f", "error"),
      check("soft\u00adhyphen", "pending"),
      check("\u00a0nbsp", "pending"),
    ],
  });
  assert.deepEqual(adapterRequiredChecks(latin), [["Compilación"], ["e\u0301", "\u00a1\u036f"]]);
  // Past U+036F the engine's tables decide too, but for code points Python's version decides.
  const scripts = ["\u0370", "\u03a9", "Сборка", "构建", "\u{1F680}"];
  const unprintable = ["\u200b", "lint\u3000", "\u{1F469}\u200d\u{1F4BB}"];
  const other = range({
    checks: [...scripts, ...unprintable].map((name) => check(name, "pending")),
  });
  assert.deepEqual(adapterRequiredChecks(other), [scripts, []]);
  for (const name of ["\u0558", "\u{1fae8} flaky e2e"])
    assert.throws(() => adapterRequiredChecks(range({ checks: [check(name, "pending")] })), Defer);
});

void test("check_adapter_pending: the queue regime returns names, others hold (F1.20-F1.23)", () => {
  const current = range({
    head: "abc",
    checks: [check("CI", "pending"), check("build", "failed")],
  });
  assert.deepEqual(checkAdapterPending(current, "in-queue"), ["CI"]);
  assert.throws(() => checkAdapterPending(current, "before-enqueue"), {
    constructor: FailedRequiredChecks,
    message: "required checks failed on abc (failed: build)",
  });
  for (const regime of ["auto", "queue", undefined])
    assert.throws(() => checkAdapterPending(current, regime), {
      constructor: PendingRequiredChecks,
      message: "wait for required checks on abc, then rerun this command (pending: CI)",
    });
  const failedOnly = range({ head: "abc", checks: [check("build", "failed")] });
  assert.deepEqual(checkAdapterPending(failedOnly), []);
  assert.deepEqual(checkAdapterPending(failedOnly, "in-queue"), []);
  assert.deepEqual(checkAdapterPending(range({ checks: [] })), []);
  // The head is read only to raise: missing is Python's KeyError, and the hold keeps a non-text head.
  assert.throws(
    () => checkAdapterPending(range({ checks: [check("CI", "pending")] })),
    (error) => error instanceof PyKeyError && error.message === "'head'",
  );
  assert.throws(
    () => checkAdapterPending(range({ head: 5, checks: [check("CI", "pending")] })),
    (e) => e instanceof PendingRequiredChecks && e.head === 5 && e.message.includes("on 5,"),
  );
});

void test("_manual_check_route quotes the gh pr checks command like shlex.join", () => {
  assert.deepEqual(manualCheckRoute("github.com", "org/repo", "7", "abc"), [
    "gh pr checks 7 --repo github.com/org/repo --web",
    "verify required checks on abc with gh pr checks 7 --repo github.com/org/repo --web, " +
      "then use the repository's Land process",
  ]);
  assert.equal(
    manualCheckRoute("ghe.example:8443", "o r/it's", "1 2", "abc")[0],
    `gh pr checks '1 2' --repo 'ghe.example:8443/o r/it'"'"'s' --web`,
  );
});

void test("githubCheckEvidence keeps only passing checks from the exact review head", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const item = { repo: "github.com/example/project", itemId: "42" };
  const runEvidence = (outcome: ExecOutcome, targetHead = head) => {
    const exec: Exec = () => outcome;
    const ctx: GhContext = {
      exec,
      clock: { monotonic: () => 0 },
      probe: () => "runs",
      plain: () => true,
      cwd: "/repo",
      env: { PATH: "/bin" },
    };
    return githubCheckEvidence(ctx, item, targetHead);
  };
  const exit = (stdout: string, status = 0): ExecOutcome => ({
    kind: "exit",
    status,
    stdout: new TextEncoder().encode(stdout),
    stderr: new Uint8Array(),
  });
  const data = {
    headRefOid: head,
    statusCheckRollup: [
      { name: "Unit tests", conclusion: "SUCCESS" },
      { context: "Build", state: "SUCCESS", isRequired: true },
      { name: "Integration tests", conclusion: "SKIPPED", isRequired: false },
      { context: "Lint", state: "FAILURE" },
      { name: "Lint", conclusion: "SUCCESS" },
      { name: "Unknown", conclusion: "SUCCESS" },
      { name: "Unknown" },
      { name: "Unit tests", conclusion: "SUCCESS" },
    ],
  };
  const runPassed = (outcome: ExecOutcome, targetHead = head) => {
    const exec: Exec = () => outcome;
    const ctx: GhContext = {
      exec,
      clock: { monotonic: () => 0 },
      probe: () => "runs",
      plain: () => true,
      cwd: "/repo",
      env: { PATH: "/bin" },
    };
    return passedGithubChecks(ctx, item, targetHead);
  };
  const [checks, err] = runEvidence(exit(JSON.stringify(data)));
  assert.equal(err, null);
  assert.deepEqual(checks, [
    { name: "Build", status: "passed", required: true },
    { name: "Integration tests", status: "skipped", required: false },
    { name: "Lint", status: "failed" },
    { name: "Unit tests", status: "passed" },
    { name: "Unknown", status: "pending" },
  ]);
  assert.deepEqual(runPassed(exit(JSON.stringify(data))), [["Build", "Unit tests"], null]);
  assert.deepEqual(runPassed(exit(JSON.stringify(data)), base), [[], `stale head ${head}`]);
  assert.deepEqual(runPassed(exit(JSON.stringify({ headRefOid: head, statusCheckRollup: [] }))), [
    [],
    null,
  ]);
  assert.deepEqual(runPassed(exit("", 1)), [[], "gh exit 1"]);
  assert.deepEqual(runPassed({ kind: "timeout" }), [[], "gh timed out after 15 seconds"]);
});
