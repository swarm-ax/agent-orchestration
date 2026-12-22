// The paths review-pack reads from a hermetic patch (#617 B3c-2): for every `diff --git` header
// shape, including names that contain " b/" or " a/" and headers with no ---/+++ lines (binary,
// mode-only, empty new file), they match Git's own NUL-delimited name-status.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { hermeticRange } from "./review-pack/hermetic-git.ts";
import { parseUnifiedDiff } from "./tools-cli-diff.ts";

void test("every diff --git header shape names the paths Git's -z name-status does", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "orch-diff-headers-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const config = ["user.name=T", "user.email=t@example.com", "commit.gpgSign=false"];
    const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q");
  write("src/a.ts", "base\n");
  write("x b/src/m.ts", "unchanged\n");
  write("p b/q.ts", "renamed as is\n".repeat(5));
  write("a b/ b/c", "one\n");
  write("x a/y.ts", "one\n");
  const base = commit("base");
  write("x b/src/a.ts", "\0different");
  chmodSync(join(cwd, "x b/src/m.ts"), 0o755);
  write("empty b/new.ts", "");
  mkdirSync(join(cwd, "r b"));
  renameSync(join(cwd, "p b/q.ts"), join(cwd, "r b/q.ts"));
  write("a b/ b/c", "two\n");
  write("x a/y.ts", "two\n");
  const head = commit("head");
  const patch = hermeticRange(base, head, { cwd, env: process.env }).patch();
  // Binary, mode-only and empty files have a header only: no ---/+++ line names them again.
  for (const name of ["x b/src/a.ts", "x b/src/m.ts", "empty b/new.ts"])
    assert.ok(!patch.includes(`+++ b/${name}`), patch);
  const fields = git("diff-tree", "-r", "-z", "-M", "--name-status", base, head).split("\0");
  const expected: [string | undefined, string][] = [];
  for (let at = 0; at + 1 < fields.length;) {
    const rename = fields[at]?.startsWith("R") === true;
    expected.push(
      rename ? [fields[at + 1], fields[at + 2] ?? ""] : [undefined, fields[at + 1] ?? ""],
    );
    at += rename ? 3 : 2;
  }
  const parsed = parseUnifiedDiff(patch).map(({ previousPath, path }) => [previousPath, path]);
  const sorted = (rows: unknown[][]) => rows.map((row) => JSON.stringify(row)).sort();
  assert.equal(expected.length, 6);
  assert.deepEqual(sorted(parsed), sorted(expected));
});

void test("a header with two different names and nothing after it keeps the name after b/", () => {
  // Only a hand-written --diff patch has one; the halves never match, so no split is invented.
  const patch = "diff --git a/old.bin b/new.bin\nBinary files a/old.bin and b/new.bin differ\n";
  assert.deepEqual(
    parseUnifiedDiff(patch).map(({ path }) => path),
    ["new.bin"],
  );
});
