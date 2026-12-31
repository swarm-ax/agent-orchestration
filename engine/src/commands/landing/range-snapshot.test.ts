import assert from "node:assert/strict";
import { test } from "node:test";

import { rangeSnapshot } from "./range-snapshot.ts";

const a = "a".repeat(40),
  b = "b".repeat(40);
const result = (code: number) => ({
  code,
  stdout: "",
  text: "",
  stdoutBytes: new Uint8Array(),
  stderr: "",
});

void test("a new range snapshot rereads objects, and mutable or failed reads never stick", () => {
  const tree = ["rev-parse", a + "^{tree}"];
  let calls = 0;
  const read = () => result(++calls === 1 ? 1 : 0);
  const git = rangeSnapshot(read);
  git(tree);
  git(tree);
  git(tree);
  git(["rev-parse", "HEAD"]);
  git(["rev-parse", "HEAD"]);
  rangeSnapshot(read)(tree);
  assert.equal(calls, 5);
});

void test("cache a negative ancestry answer but retry an error and recheck drivers", () => {
  const calls: string[] = [];
  const git = rangeSnapshot((args) => {
    calls.push(String(args[0]));
    return result(calls.length === 1 ? 128 : 1);
  });
  for (let i = 0; i < 3; i++) git(["merge-base", "--is-ancestor", a, b]);
  for (let i = 0; i < 2; i++) git(["merge-tree", "--write-tree", a, b]);
  assert.deepEqual(calls, [
    "merge-base",
    "merge-base",
    "config",
    "merge-tree",
    "config",
    "merge-tree",
  ]);
});

void test("ambiguous driver discovery blocks the replay", () => {
  for (const answer of [result(0), result(128), { ...result(1), stderr: "warning" }]) {
    const git = rangeSnapshot((args) => {
      assert.equal(args[0], "config");
      return answer;
    });
    assert.throws(
      () => git(["show", "--remerge-diff", a]),
      (e: unknown) => e instanceof Error && e.message.includes("external Git"),
    );
  }
});
