import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { spawnExec } from "../../core/entry.ts";
import { replayObjects } from "./admission-io.ts";
import { nodeTempTree } from "./forge/entry.ts";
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
        timeoutMs: PROCESS_HANG_TIMEOUT_MS,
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

for (const stage of ["mkdir", "write"])
  void test("failed alternate " + stage + " is cleaned up and never reused", (t) => {
    const make = nodeTempTree.make.bind(nodeTempTree);
    const directories: string[] = [];
    t.mock.method(nodeTempTree, "make", (prefix: string) => {
      const directory = make(prefix);
      directories.push(directory);
      if (stage === "mkdir") writeFileSync(directory + "/info", "");
      return directory;
    });
    let attempts = 0;
    if (stage === "write") {
      t.mock.method(fs, "writeFileSync", (path: string) => {
        assert.equal(path, directories.at(-1) + "/info/alternates");
        attempts++;
        throw new Error("cannot write alternates");
      });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
    }
    const replay = replayObjects(({ args }) => {
      assert.equal(args[0], "rev-parse");
      return {
        kind: "exit",
        status: 0,
        stdout: Buffer.from("/objects\n"),
        stderr: Buffer.alloc(0),
      };
    });
    try {
      for (let i = 0; i < 2; i++) {
        const result = replay.exec({
          file: "git",
          args: ["merge-tree", "--write-tree", "a", "b"],
          env: {},
          cwd: "/",
          input: new Uint8Array(),
          timeoutMs: 1000,
        });
        assert.equal(result.kind, "error");
      }
      assert.equal(new Set(directories).size, 2);
      if (stage === "write") assert.equal(attempts, 2);
    } finally {
      replay.close();
    }
    for (const directory of directories) assert.ok(!existsSync(directory));
  });

// The optional owner helper receives only the fixture object directory and must
// restore it on "restore". Unprivileged runs inject the same denial at the syscall.
for (const foreign of [false, true])
  for (const packed of [false, true])
    void test(`denied replay refresh, foreign owner=${foreign}, packed=${packed}`, (t) => {
      const helper = process.env["AO_TEST_OBJECT_OWNER"];
      // capability: foreign ownership requires a privileged fixture helper.
      if (foreign && helper === undefined) return t.skip("needs an object ownership helper");
      // capability: syscall fault injection requires Linux strace.
      if (!existsSync("/usr/bin/strace")) return t.skip("requires Linux strace");
      const { repo, dir, env, base, head } = makeRepoFixture();
      let changed = false;
      t.after(() => {
        if (changed && helper !== undefined)
          execFileSync(helper, ["restore", repo + "/.git/objects"]);
        rmSync(dir, { recursive: true, force: true });
      });
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
      git("checkout", "-q", "--detach", base);
      writeFileSync(repo + "/side", "side");
      git("add", "side");
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "side");
      const side = git("rev-parse", "HEAD");
      const tree = git("merge-tree", "--write-tree", head, side);
      git("update-ref", "refs/keep/tree", tree);
      if (packed) git("repack", "-adq");
      const original = repo + "/.git/objects";
      const trace = dir + "/trace";
      if (foreign && helper !== undefined) {
        execFileSync(helper, ["change", original]);
        changed = true;
        assert.notEqual(fs.statSync(original).uid, process.getuid?.());
      }
      const replay = replayObjects((req) => {
        if (!req.args.includes("merge-tree")) return spawnExec(req);
        const inject = foreign ? [] : ["-e", "inject=utimensat:error=EACCES"];
        return spawnExec({
          ...req,
          file: "/usr/bin/strace",
          args: [
            "-f",
            "-qq",
            "-s",
            "1024",
            "-o",
            trace,
            "-e",
            "trace=utimensat,openat",
            ...inject,
            "git",
            ...req.args,
          ],
        });
      });
      try {
        const result = replay.exec({
          file: "git",
          cwd: repo,
          env,
          args: ["merge-tree", "--write-tree", head, side],
          input: new Uint8Array(),
          timeoutMs: PROCESS_HANG_TIMEOUT_MS,
        });
        assert.equal(result.kind, "exit");
        assert.equal(result.status, 0);
        assert.equal(Buffer.from(result.stdout).toString().trim(), tree);
        const calls = fs.readFileSync(trace, "utf8").split("\n");
        assert.ok(calls.some((line) => line.includes("utimensat(") && line.includes("EACCES")));
        const writes = calls.filter(
          (line) => line.includes("tmp_obj_") && line.includes("O_CREAT"),
        );
        assert.ok(writes.length > 0 && writes.every((line) => line.includes("orch-replay-")));
      } finally {
        replay.close();
      }
    });
