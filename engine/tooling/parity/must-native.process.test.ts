import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { check, readGaps, readRows, type Gap, type Row } from "./must-native.ts";

const dir = mkdtempSync(join(tmpdir(), "must-native-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in for the native binary: `cases` is the body of a `case "$1" in` block. */
function binary(name: string, cases: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\ncase "$1" in\n${cases}\nesac\n`);
  chmodSync(path, 0o755);
  return path;
}

const fallsBack = 'exec python3 -I "$AO_PYTHON_CLI" "$@"';
const native = binary(
  "native",
  `policy) echo answered ;;\nreport) echo "error: refused" >&2; exit 2 ;;\n*) ${fallsBack} ;;`,
);
const rows: Row[] = [
  { args: ["policy"], expect: "handled", stage: 1 },
  { args: ["report"], expect: "handled: refusal", stage: 3 },
  { args: ["usage"], expect: "deferred: needs Python", stage: 3 },
  { args: ["rebalance"], expect: "retired" },
];
const gap = (args: string[]): Gap => ({ args, reason: "test", owner: "test" });

void test("a binary that answers every handled row passes, and deferred rows are not run", () => {
  assert.deepEqual(check(native, rows, []), []);
});

void test("an unlisted row that falls to Python is named with its repeat command", () => {
  const partial = binary("partial", `policy) echo answered ;;\n*) ${fallsBack} ;;`);
  const [problem = "", ...rest] = check(partial, rows, []);
  assert.deepEqual(rest, []);
  assert.match(problem, /^report \[handled: refusal, stage 3\]: fell to Python \(exit 97\)/u);
  assert.match(
    problem,
    /repeat: cd engine && node tooling\/parity\/must-native\.ts .* --row '\["report"\]'/u,
  );
  assert.deepEqual(check(partial, rows, [gap(["report"])]), []);
});

void test("a crash or an exit code the row's kind does not allow is a binary error", () => {
  const broken = binary(
    "broken",
    `policy) echo "TypeError: x" >&2; exit 1 ;;\nreport) exit 0 ;;\n*) ${fallsBack} ;;`,
  );
  const [policy = "", report = "", ...rest] = check(broken, rows, []);
  assert.deepEqual(rest, []);
  assert.match(policy, /^policy .*: binary error: exit 1, not 0\n  stderr: TypeError: x/u);
  assert.match(report, /^report .*: binary error: exit 0, not 1 or 2/u);
  const crash = binary("crash", `policy) kill -SEGV $$ ;;\nreport) exit 2 ;;\n*) ${fallsBack} ;;`);
  const [killed = "", ...others] = check(crash, rows, []);
  assert.deepEqual(others, []);
  assert.match(killed, /^policy .*: binary error: killed by SIGSEGV/u);
});

void test("a refusal row that prints more than refusal lines is a binary error", () => {
  const noisy = binary(
    "noisy",
    `policy) echo answered ;;\nreport) printf 'TypeError: x\\n    at run\\n' >&2; exit 2 ;;\n*) ${fallsBack} ;;`,
  );
  const [report = "", ...rest] = check(noisy, rows, []);
  assert.deepEqual(rest, []);
  assert.match(report, /^report .*: binary error: exit 2 with lines a refusal does not print\n/u);
  assert.match(report, /\n {2}stderr: TypeError: x ~ {5}at run\n/u);
});

void test("a refusal or handled row that trips the write guard fails", () => {
  const guarded = binary(
    "guarded",
    [
      `policy) printf 'error: engine failed after writing /tmp/p.md; skipped Python fallback\\naction: run cat /tmp/p.md\\n' >&2; exit 1 ;;`,
      `report) printf 'error: engine failed after writing /tmp/l.jsonl; skipped Python fallback\\naction: run tail -n 5 /tmp/l.jsonl\\n' >&2; exit 1 ;;`,
      `*) ${fallsBack} ;;`,
    ].join("\n"),
  );
  const [policy = "", report = "", ...rest] = check(guarded, rows, []);
  assert.deepEqual(rest, []);
  assert.match(policy, /^policy .*: write guard tripped \(deferred after write\)\n/u);
  assert.match(report, /^report .*: write guard tripped \(deferred after write\)\n/u);
});

void test("argparse's refusal of words no subcommand takes is a refusal", () => {
  const usage = "usage: orch.py [-h] <command> ...";
  const words = binary(
    "words",
    `policy) echo answered ;;\nreport) printf '${usage}\\norch.py: error: unrecognized arguments: x\\n' >&2; exit 2 ;;\n*) ${fallsBack} ;;`,
  );
  assert.deepEqual(check(words, rows, []), []);
});

void test("a listed row stays listed only while it falls to Python", () => {
  const changed = binary(
    "changed",
    `policy) kill -SEGV $$ ;;\nreport) exit 3 ;;\n*) ${fallsBack} ;;`,
  );
  const listed = [gap(["policy"]), gap(["report"])];
  const [policy = "", report = "", ...rest] = check(changed, rows, listed);
  assert.deepEqual(rest, []);
  const only =
    "src/slice-router/host-shape/native-gaps.json lists it, but only for a fall to Python \\(exit 97\\)";
  assert.match(
    policy,
    new RegExp(`^policy .*: binary error: killed by SIGSEGV\n.*\n.*\n  ${only}`, "u"),
  );
  assert.match(
    report,
    new RegExp(`^report .*: binary error: exit 3, not 1 or 2\n.*\n.*\n  ${only}`, "u"),
  );
  const falls = binary("falls", `report) exit 2 ;;\n*) ${fallsBack} ;;`);
  assert.deepEqual(check(falls, rows, [gap(["policy"])]), []);
});

void test("a listed row that answers, and a listed row that is not handled, must leave the list", () => {
  const problems = check(native, rows, [gap(["policy"]), gap(["usage"])]);
  assert.deepEqual(problems, [
    "policy: answers natively now; remove it from src/slice-router/host-shape/native-gaps.json",
    "usage: not a handled row of must-answer.json; remove it from src/slice-router/host-shape/native-gaps.json",
  ]);
});

void test("a binary that never reaches the Python stub fails on the retired row", () => {
  const blind = binary("blind", "report) exit 2 ;;\n*) echo answered ;;");
  assert.deepEqual(check(blind, rows, []), [
    "rebalance: a retired row did not reach the Python stub (exit 97)",
  ]);
});

void test("every listed gap names a handled row once, with a reason and an owner", () => {
  const handled = new Set(
    readRows()
      .filter((row) => row.expect.startsWith("handled"))
      .map((row) => JSON.stringify(row.args)),
  );
  const listed = readGaps().map((entry) => JSON.stringify(entry.args));
  assert.equal(new Set(listed).size, listed.length, "a row is listed twice");
  for (const entry of readGaps()) {
    assert.ok(handled.has(JSON.stringify(entry.args)), `${entry.args.join(" ")} is not handled`);
    assert.ok(entry.reason.trim() !== "" && entry.owner.trim() !== "", entry.args.join(" "));
  }
});
