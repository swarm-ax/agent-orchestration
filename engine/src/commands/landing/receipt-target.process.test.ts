import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { spawnTextExec } from "../../core/entry.ts";
import { reviewGit } from "../review/refs.ts";
import { git as run, makeRepoFixture } from "./node-compositor-fixture.test.ts";
import { watchRef, watchTarget } from "./receipt-target.ts";
import { blankTarget } from "./target-project.ts";

const ORIGIN = "refs/remotes/origin";
const failed = { code: 1, text: "", stdout: "", stderr: "", stdoutBytes: new Uint8Array() };
const git = () => failed;
const tagArgs = ["-c", "user.name=a", "-c", "user.email=a@b", "tag", "-a", "-m", "t"];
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
  assert.equal(target(), false);
  assert.throws(watchRef(git, repo, ref, null), moved(ref));
});

void test("a target without a remote is never confirmed", (t) => {
  const { repo } = fixture(t);
  const target = blankTarget(null, null, null);
  assert.throws(
    watchTarget(git, repo, target).prepare,
    moved(`refs/remotes/null/${target.branch}`),
  );
});

void test("a ref that Git cannot read confirms nothing, not even itself", (t) => {
  const { base, repo, write } = fixture(t);
  const ref = `${ORIGIN}/main`;
  write(ref, `ref: ${ref}`);
  for (const expected of [undefined, null, "", base])
    assert.throws(watchRef(git, repo, ref, expected), moved(ref));
  // A ref that only Git can read leaves the whole command to Python.
  const resolved = () => ({ ...failed, code: 0, text: base });
  for (const expected of [undefined, base])
    assert.throws(() => watchRef(resolved, repo, ref, expected, base), {
      message: "receipt target",
    });
  assert.throws(watchRef(resolved, repo, ref, undefined, "another tip"), moved(ref));
});

void test("a tip is checked by its id, not by the ref that held it", async (t) => {
  const { base, repo, write } = fixture(t);
  const ref = `${ORIGIN}/main`;
  const real = reviewGit(spawnTextExec, { cwd: repo, env: process.env });
  const other = run(repo, ["commit-tree", "HEAD^{tree}", "-m", "other"]);
  run(repo, [...tagArgs, "same", base]);
  run(repo, [...tagArgs, "other", other]);
  const [same, moved1] = ["same", "other"].map((name) =>
    run(repo, ["rev-parse", "refs/tags/" + name]),
  );
  assert.ok(same !== undefined && moved1 !== undefined);
  for (const expected of [undefined, base])
    for (const [name, tip, passes] of [
      ["another commit", other, false],
      ["a tag of another commit", moved1, false],
      ["a tag of the same commit", same, true],
    ] as const)
      await t.test(`${name}, ${expected === undefined ? "with" : "without"} a plan`, () => {
        write(ref, base);
        // The approved tip is back only while Git reads.
        const back: typeof real = (args) => {
          write(ref, base);
          const out = real(args);
          write(ref, tip);
          return out;
        };
        const prepare = watchRef(back, repo, ref, expected);
        write(ref, tip);
        if (passes) assert.equal(prepare()(), true);
        else assert.throws(prepare, moved(ref));
      });
});

void test("only a receipt without a plan prepares a tip that moved under the locks again", (t) => {
  const { base, repo, write } = fixture(t);
  const ref = `${ORIGIN}/main`;
  run(repo, [...tagArgs, "same", base]);
  const real = reviewGit(spawnTextExec, { cwd: repo, env: process.env });
  const [direct, plan] = [watchRef(real, repo, ref, base), watchRef(real, repo, ref)];
  const [check, planned] = [direct(), plan()];
  write(ref, run(repo, ["rev-parse", "refs/tags/same"]));
  assert.equal(check(), false);
  assert.throws(planned, moved(ref));
  assert.equal(direct()(), true);
  // A tag from the start keeps its approval when the ref becomes the commit itself.
  const tagged = watchRef(real, repo, ref);
  write(ref, base);
  assert.equal(tagged()(), true);
});
