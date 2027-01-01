import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { makeRepoFixture } from "./node-compositor-fixture.test.ts";
import { watchRef, watchTarget } from "./receipt-target.ts";
import { blankTarget } from "./target-project.ts";

const ORIGIN = "refs/remotes/origin";
const failed = { code: 1, text: "", stdout: "", stderr: "", stdoutBytes: new Uint8Array() };
const git = () => failed;
const moved = (ref: string) => ({
  message: `${ref} changed before writing the landing receipt`,
});
function fixture(t: TestContext) {
  const { base, dir, repo } = makeRepoFixture("");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (ref: string, text: string) => writeFileSync(join(repo, ".git", ref), text + "\n");
  return { base, repo, write };
}

void test("a target without a local tip stays approved until it has one", (t) => {
  const { base, repo, write } = fixture(t);
  const ref = `${ORIGIN}/absent`;
  const target = watchRef(git, repo, ref, null)();
  assert.equal(target(), true);
  write(ref, base);
  assert.throws(target, moved(ref));
});

void test("a target without a remote is never confirmed", (t) => {
  const { repo } = fixture(t);
  const target = blankTarget(null, null, null);
  assert.throws(watchTarget(git, repo, target), moved(`refs/remotes/null/${target.branch}`));
});

void test("a ref that Git cannot read confirms nothing, not even itself", (t) => {
  const { base, repo, write } = fixture(t);
  const ref = `${ORIGIN}/main`;
  write(ref, `ref: ${ref}`);
  for (const expected of [undefined, null, "", base])
    assert.throws(watchRef(git, repo, ref, expected), moved(ref));
});
