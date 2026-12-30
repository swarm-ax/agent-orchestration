import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { nodeCapHooks } from "./node-cap-hooks.ts";
import { Defer } from "./report-text.ts";

const box = mkdtempSync(join(tmpdir(), "ao-node-cap-hooks-"));
after(() => rmSync(box, { recursive: true, force: true }));

const gitEnv = {
  PATH: process.env.PATH ?? "",
  LANG: "C.UTF-8",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_AUTHOR_DATE: "2026-12-01T00:00:00Z",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_DATE: "2026-12-01T00:00:00Z",
};

function makeRepo() {
  const dir = join(box, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", "--template=", dir], { env: gitEnv });
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, env: gitEnv, encoding: "utf8" }).trim();
  const commit = (msg: string) => {
    git("add", "-A");
    git("commit", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  writeFileSync(join(dir, "file.txt"), "one\n");
  const base = commit("base");
  writeFileSync(join(dir, "file.txt"), "one\ntwo\n");
  const textHead = commit("text");
  writeFileSync(join(dir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  const binHead = commit("binary");
  writeFileSync(join(dir, "raw.txt"), Buffer.from([0xff, 0xfe, 0x0a]));
  const nonUtf8Head = commit("non-utf8");
  return { dir, base, textHead, binHead, nonUtf8Head };
}

function makeHooks(dir: string, base: string, head: string) {
  return nodeCapHooks(
    { base },
    dir,
    "demo",
    {
      path: join(box, "ledger.jsonl"),
      record: { ref: "PR-1", head },
      now: "2026-12-01T00:00:00+00:00",
      selfLimit: 3,
      aliases: new Map(),
      options: {},
      adjudicate: false,
      coordinates: { base, head },
      target: {
        reviewable: true,
        policy: {},
        version: { head, target: ["main", base, "origin"] },
      },
    },
    gitEnv,
    () => "retry",
  );
}

const repo = makeRepo();

const HEX40 = pythonRegex(String.raw`^[0-9a-f]{40}\Z`);
const HEX64 = pythonRegex(String.raw`^[0-9a-f]{64}\Z`);

void test("nodePatchId hashes UTF-8 text diffs and reports empty diffs", () => {
  const hooks = makeHooks(repo.dir, repo.base, repo.textHead);
  const nonempty = hooks.patch.patchId(repo.base, repo.textHead);
  assert.equal(nonempty.diff, "nonempty");
  assert.ok(nonempty.patch !== undefined);
  assert.equal(nonempty.patch.length, 2);
  assert.ok(HEX40.test(nonempty.patch[0]));
  assert.ok(HEX64.test(nonempty.patch[1]));
  assert.deepEqual(hooks.patch.patchId(repo.base, repo.base), { diff: "empty" });
});

void test("nodePatchId defers binary and non-UTF-8 diffs to Python", () => {
  const hooks = makeHooks(repo.dir, repo.base, repo.textHead);
  assert.throws(
    () => hooks.patch.patchId(repo.textHead, repo.binHead),
    (error: unknown) =>
      error instanceof Defer && error.message === "binary or non-UTF-8 diff needs Python",
  );
  assert.throws(
    () => hooks.patch.patchId(repo.binHead, repo.nonUtf8Head),
    (error: unknown) =>
      error instanceof Defer && error.message === "binary or non-UTF-8 diff needs Python",
  );
});

void test("nodeCapHooks observe key order and VersionObservation compare", () => {
  const hooks = makeHooks(repo.dir, repo.base, repo.textHead);
  const prior = { base: repo.base, head: repo.textHead, run_id: "r0" };
  const observed = hooks.patch.observe(
    { ref: "PR-1", run_id: "r1", base: repo.base, head: repo.textHead },
    prior,
  );
  assert.deepEqual(observed, {
    target: ["main", repo.base, "origin"],
    source: "manual",
    supplied: repo.base,
  });
  assert.deepEqual(Object.keys(observed), ["target", "source", "supplied"]);
  assert.ok(!("missing" in observed));
  assert.deepEqual(hooks.patch.compare(prior, observed), { kind: "identical" });
  const other = hooks.patch.observe(
    { ref: "PR-1", run_id: "r2", base: repo.base, head: repo.base },
    prior,
  );
  assert.deepEqual(other, { source: "manual", supplied: repo.base });
  assert.deepEqual(Object.keys(other), ["source", "supplied"]);
  assert.deepEqual(hooks.patch.compare(prior, other), { kind: "patch-changed" });
});
