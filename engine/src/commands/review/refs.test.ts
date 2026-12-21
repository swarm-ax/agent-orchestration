import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExecOutcome, ExecRequest } from "../../core/entry.ts";
import {
  isCommitSha,
  mergeBases,
  reviewCommit,
  reviewGit,
  reviewRange,
  safeRef,
  uniqueMergeBase,
} from "./entry.ts";

const SHA = "a".repeat(40);
const SHA256 = "b".repeat(64);
const bytes = (text: string) => new TextEncoder().encode(text);
const exit = (status: number, stdout = "", stderr = ""): ExecOutcome => ({
  kind: "exit",
  status,
  stdout: bytes(stdout),
  stderr: bytes(stderr),
});

function fakeGit(answer: (args: readonly string[]) => ExecOutcome) {
  const calls: (readonly string[])[] = [];
  const exec = (request: ExecRequest) => {
    calls.push(request.args);
    return answer(request.args);
  };
  return { calls, git: reviewGit(exec, { cwd: "/repo", env: { PATH: "/bin" } }) };
}

void test("recognizes only full lowercase SHA-1 or SHA-256 object names", () => {
  for (const value of [SHA, SHA256]) assert.equal(isCommitSha(value), true, value);
  for (const value of [
    "a".repeat(39),
    "a".repeat(41),
    "a".repeat(63),
    "A".repeat(40),
    `${SHA}\n`,
    ` ${SHA}`,
    "g".repeat(40),
    "",
  ])
    assert.equal(isCommitSha(value), false, JSON.stringify(value));
});

void test("rejects refs that git could read as options, ranges or control text", () => {
  for (const ref of [
    "main",
    "origin/main",
    "v1.2",
    "main@{0}",
    "HEAD~1",
    "caf\u00e9",
    "a\ufeffb",
    SHA,
  ])
    assert.equal(safeRef(ref, "base"), ref);
  for (const ref of [
    "",
    "-x",
    "--all",
    "--output=/tmp/x",
    "main..HEAD",
    "main...HEAD",
    "a..",
    "a b",
    "a\tb",
    "a\nb",
    "a\rb",
    "a\x00b",
    "a\x1fb",
    "a\x7fb",
    "a\x85b",
    "a\u00a0b",
    "a\u2028b",
    "a\u3000b",
  ])
    assert.throws(() => safeRef(ref, "base"), { message: "invalid base ref" }, JSON.stringify(ref));
  assert.throws(() => safeRef(undefined, "head"), { message: "invalid head ref" });
  assert.throws(() => safeRef(7, "head"), { message: "invalid head ref" });
});

void test("resolves HEAD or a full SHA with replace objects off and options ended", () => {
  const { calls, git } = fakeGit(() => exit(0, `${SHA}\n`));
  assert.equal(reviewCommit(git, "HEAD"), SHA);
  assert.equal(reviewCommit(git, SHA.toUpperCase()), SHA);
  assert.deepEqual(calls, [
    ["--no-replace-objects", "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"],
    ["--no-replace-objects", "rev-parse", "--verify", "--end-of-options", `${SHA}^{commit}`],
  ]);
});

void test("never spawns git for abbreviated, option-looking or symbolic revisions", () => {
  const { calls, git } = fakeGit(() => exit(0, `${SHA}\n`));
  for (const revision of [
    SHA.slice(0, 7),
    "-x",
    "--all",
    "main",
    "head",
    "main@{0}",
    "HEAD~1",
    `${SHA}\n`,
    `${SHA}..HEAD`,
    "",
    undefined,
    42,
  ])
    assert.equal(reviewCommit(git, revision), undefined, JSON.stringify(revision));
  assert.deepEqual(calls, []);
});

void test("rejects a SHA that peels to another commit, such as an annotated tag", () => {
  const { git } = fakeGit(() => exit(0, `${"c".repeat(40)}\n`));
  assert.equal(reviewCommit(git, SHA), undefined);
  assert.equal(reviewCommit(git, "HEAD"), "c".repeat(40));
});

void test("rejects a failed or malformed rev-parse answer", () => {
  for (const outcome of [
    exit(128, "", "fatal: bad revision"),
    exit(0, "not-a-sha\n"),
    exit(0, `${SHA.slice(0, 12)}\n`),
    exit(0, `${SHA}\n${SHA}\n`),
    { kind: "timeout" } as const,
    { kind: "error", message: "spawn git ENOENT" } as const,
  ]) {
    const { git } = fakeGit(() => outcome);
    assert.equal(reviewCommit(git, "HEAD"), undefined, JSON.stringify(outcome));
  }
});

void test("returns only a unique merge base", () => {
  const unique = fakeGit(() => exit(0, `${SHA}\n`));
  assert.equal(uniqueMergeBase(unique.git, "x", "y"), SHA);
  assert.deepEqual(unique.calls, [["--no-replace-objects", "merge-base", "--all", "x", "y"]]);
  assert.equal(
    uniqueMergeBase(fakeGit(() => exit(0, `${SHA}\n${SHA256}\n`)).git, "x", "y"),
    undefined,
  );
  assert.equal(uniqueMergeBase(fakeGit(() => exit(1)).git, "x", "y"), undefined);
  const skipped = fakeGit(() => exit(0, `${SHA}\n`));
  assert.equal(uniqueMergeBase(skipped.git, "", "y"), undefined);
  assert.equal(uniqueMergeBase(skipped.git, "x", undefined), undefined);
  assert.deepEqual(skipped.calls, []);
});

void test("lists every merge base so callers can reject criss-cross history", () => {
  const both = fakeGit(() => exit(0, `${SHA}\n${SHA256}\n`));
  assert.deepEqual(mergeBases(both.git, "x", "y"), [SHA, SHA256]);
  assert.deepEqual(both.calls, [["--no-replace-objects", "merge-base", "--all", "x", "y"]]);
  assert.deepEqual(mergeBases(fakeGit(() => exit(0, `${SHA}\n`)).git, "x", "y"), [SHA]);
  for (const outcome of [exit(1), exit(0), exit(0, `${SHA}\nmain\n`)])
    assert.equal(mergeBases(fakeGit(() => outcome).git, "x", "y"), undefined);
  const skipped = fakeGit(() => exit(0, `${SHA}\n`));
  assert.equal(mergeBases(skipped.git, "-x", "y"), undefined);
  assert.deepEqual(skipped.calls, []);
});

void test("names both range ends as full commit SHAs or asks for them", () => {
  const head = "d".repeat(40);
  const { calls, git } = fakeGit((args) =>
    exit(0, `${args.at(-1)?.startsWith("HEAD") === true ? head : SHA}\n`),
  );
  assert.deepEqual(reviewRange(git, SHA, undefined), { ok: true, base: SHA, head });
  assert.deepEqual(reviewRange(git, SHA, ""), { ok: true, base: SHA, head });
  assert.equal(calls.filter((args) => args.at(-1) === "HEAD^{commit}").length, 2);
  const action = "pass the current --base and --head to classify changed paths";
  assert.deepEqual(reviewRange(git, "main", undefined), { ok: false, action });
  assert.deepEqual(reviewRange(git, undefined, SHA), { ok: false, action });
  assert.deepEqual(reviewRange(git, SHA, SHA.slice(0, 7)), { ok: false, action });
});
