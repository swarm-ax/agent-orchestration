import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import { spawnExec } from "../../core/entry.ts";
import { replayObjects } from "./admission-io.ts";
import { makeRepoFixture } from "./node-compositor-fixture.test.ts";

for (const mode of ["nonGit", "otherRepo", "alternate"]) {
  void test("merged-result replay resolves --repo-dir from " + mode, (t) => {
    const { repo, dir, env, base, head } = makeRepoFixture();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const other = join(dir, "empty");
    execFileSync("git", ["init", "-q", other], { env });
    const cwd = mode === "nonGit" ? dir : other;
    const root = mode === "alternate" ? other : repo;
    const directories = new Set<string>();
    const replay = replayObjects((req) => {
      const objects = req.env["GIT_OBJECT_DIRECTORY"];
      if (objects !== undefined) directories.add(objects);
      return spawnExec(req);
    });
    const run = (from: string, args: string[], alternate = false) => {
      const result = replay.exec({
        file: "git",
        cwd: from,
        args,
        input: new Uint8Array(),
        timeoutMs: 10000,
        env: alternate
          ? { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(repo, ".git/objects") }
          : env,
      });
      assert.equal(result.kind, "exit");
      assert.equal(result.status, 0, Buffer.from(result.stderr).toString());
      return Buffer.from(result.stdout).toString().trim();
    };
    const merge = ["--no-replace-objects", "merge-tree", "--write-tree", base, head];
    try {
      run(
        root,
        ["show", "--format=", head, "--", "--remerge-diff", "--write-tree"],
        mode === "alternate",
      );
      assert.equal(directories.size, 0);
      const tree = run(cwd, ["-C", root, ...merge], mode === "alternate");
      assert.equal(run(root, ["cat-file", "-t", tree], mode === "alternate"), "tree");
      assert.equal(
        run(dir, ["-C", "empty", "-C", relative(other, root), ...merge], mode === "alternate"),
        tree,
      );
      assert.equal(directories.size, 1);
      const second = root === other ? repo : other;
      assert.equal(run(second, merge, second === other), tree);
      assert.equal(directories.size, 2);
    } finally {
      replay.close();
    }
    for (const path of directories) assert.ok(!existsSync(path));
  });
}

void test("a failed or ambiguous object lookup stops replay before a Git write", () => {
  for (const path of [null, "relative\n", "/truncated", "/a\n/b\n", "/bad\0path\n", "/bad�\n"]) {
    const replay = replayObjects((request) => {
      assert.equal(request.args[0], "rev-parse");
      if (path === null) return { kind: "timeout" };
      return { kind: "exit", status: 0, stdout: Buffer.from(path), stderr: Buffer.alloc(0) };
    });
    try {
      const result = replay.exec({
        file: "git",
        args: ["merge-tree", "--write-tree", "a", "b"],
        env: {},
        cwd: "/",
        input: new Uint8Array(),
        timeoutMs: 1000,
      });
      assert.equal(result.kind, "error");
    } finally {
      replay.close();
    }
  }
});
