import assert from "node:assert/strict";
import {
  chmodSync,
  statSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { test } from "node:test";

import { spawnUtf8Exec } from "../../core/entry.ts";
import { Defer } from "../review/report-text.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { nodeTempTree } from "./forge/entry.ts";
import { setup, ref } from "./full-range-fixture.process.test.ts";
import { cleanRow, git as gitAt, makeRepoFixture } from "./node-compositor-fixture.test.ts";
import { nodeCheckoutGit, rangeSnapshot, replayObjects } from "./node-facts.ts";

// Complete checkout: answer both questions, leaving only disposable objects.
// Missing blobs (reachable or offline): no fetch. External drivers: no replay.
// No route may change refs, index, work tree, packs or loose objects, or call a hook.
function snapshot(repo: string) {
  return readdirSync(repo, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => file.parentPath + "/" + file.name)
    .sort()
    .map((path) => [path, readFileSync(path)]);
}

void test("merge-tree and remerge-diff leave the entire checkout unchanged", (t) => {
  const { repo, dir, env } = makeRepoFixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => gitAt(repo, args);
  const edit = (first: string, last: string) => {
    writeFileSync(repo + "/x", first + "\n1\n2\n3\n4\n" + last + "\n");
    run("add", "x");
    run("commit", "-qm", "edit");
    return run("rev-parse", "HEAD");
  };
  const common = edit("a", "b");
  const left = edit("A", "b");
  run("checkout", "-qb", "right", common);
  const right = edit("a", "B");
  const merge = run("commit-tree", "HEAD^{tree}", "-p", left, "-p", right, "-m", "manual");
  run("branch", "manual", merge);
  run("repack", "-ad");
  const marker = dir + "/called";
  const spy = repo + "/.git/hooks/reference-transaction";
  writeFileSync(spy, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o700 });
  const config = (key: string, value: string) => run("config", key, value);
  config("core.fsmonitor", spy);
  function check(root: string, mode: "complete" | "blocked" | "missing") {
    for (const args of [
      ["merge-tree", "--write-tree", left, right],
      ["show", "--remerge-diff", "--no-ext-diff", "--no-textconv", "--format=", merge, "--"],
    ]) {
      const before = snapshot(root);
      const stores = new Set<string>();
      const replay = replayObjects((req) => {
        if (req.args.includes(args[0] ?? "")) {
          assert.equal(req.env["GIT_NO_LAZY_FETCH"], "1");
          assert.equal(req.env["GIT_ALLOW_PROTOCOL"], "");
          assert.equal(req.env["GIT_OPTIONAL_LOCKS"], "0");
          assert.ok(req.args.includes("core.fsmonitor=false"));
          assert.ok(req.args.includes("core.hooksPath=/dev/null"));
          const store = req.env["GIT_OBJECT_DIRECTORY"];
          assert.ok(store !== undefined);
          assert.equal(
            req.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"],
            JSON.stringify(root + "/.git/objects"),
          );
          stores.add(store);
        }
        return spawnUtf8Exec(req);
      });
      const read = rangeSnapshot(
        nodeCheckoutGit({ cwd: root, env, exec: replay.exec, out: assert.fail }, root),
      );
      try {
        if (mode === "blocked")
          assert.throws(
            () => read(args),
            (e: unknown) => e instanceof Defer && e.message.includes("external Git"),
          );
        else {
          const answer = read(args);
          assert.equal(answer.code === 0, mode === "complete");
          if (mode === "complete" && args[0] === "merge-tree")
            assert.equal(
              read(["cat-file", "blob", answer.text.trim() + ":x"]).stdout,
              "A\n1\n2\n3\n4\nB\n",
            );
          if (mode === "complete" && args[0] === "show") assert.ok(answer.stdout.includes("-A"));
        }
      } finally {
        replay.close();
      }
      assert.equal(stores.size, Number(mode !== "blocked"));
      for (const store of stores) assert.ok(!existsSync(store));
      assert.ok(!existsSync(marker));
      assert.deepEqual(snapshot(root), before);
    }
  }
  check(repo, "complete");
  const clone = dir + "/filtered";
  config("uploadpack.allowFilter", "true");
  gitAt(dir, ["clone", "--no-checkout", "--filter=blob:none", "file://" + repo, clone]);
  gitAt(clone, ["config", "remote.origin.uploadpack", spy]);
  check(clone, "missing");
  renameSync(repo, repo + ".offline");
  check(clone, "missing");
  renameSync(repo + ".offline", repo);
  writeFileSync(repo + "/.git/info/attributes", "x merge=spy filter=spy\n");
  config("merge.renormalize", "true");
  for (const key of [
    "merge.spy.driver",
    "filter.spy.clean",
    "filter.spy.smudge",
    "filter.spy.process",
  ]) {
    config(key, spy);
    check(repo, "blocked");
    run("config", "--unset", key);
  }
});

for (const executable of [true, false]) {
  void test("F7: shared non-UTF-8 bytes survive a rebase, executable=" + executable, (t) => {
    const fx = setup(t, '- Review-options: {"chain_automatic_merges":false}\n');
    const { repo, git } = fx;
    const edit = (first: string, last: string) => {
      const bytes = Buffer.from(first + "\n1\n2\n3\n4\n" + last + "\n\xff\n", "latin1");
      writeFileSync(repo + "/run.sh", bytes, { mode: executable ? 0o755 : 0o644 });
      git("add", "run.sh");
      git("commit", "-qm", "edit");
      return git("rev-parse", "HEAD");
    };
    const old = edit("a", "b");
    const head = edit("a", "B");
    git("checkout", "-q", "--detach", old);
    const base = edit("A", "b");
    const tip = edit("A", "B");
    const rows = [cleanRow(ref, old, head, "old"), cleanRow(ref, base, tip, "exact")];
    fx.parity(rows, 0, base);
  });
}

// A pre-lock interruption can defer only after cleanup. Under the lock, return a
// terminal error even if cleanup succeeds. Neither failure may issue a receipt.
for (const stage of ["before", "cleanup", "locked"]) {
  void test("interrupted replay: " + stage, (t) => {
    const fx = setup(t, '- Review-options: {"chain_automatic_merges":false}\n');
    const { repo, git, first, ledger, args, env } = fx;
    git("checkout", "-q", "--detach", fx.base);
    git("rm", "README.md");
    git("commit", "-qm", "delete");
    const base = git("rev-parse", "HEAD");
    git("cherry-pick", fx.head);
    const head = git("rev-parse", "HEAD");
    const rows = [first, cleanRow(ref, base, head, "exact")];
    const before = rows.map((row) => JSON.stringify(row) + "\n").join("");
    writeFileSync(ledger, before);
    git("update-ref", "refs/remotes/origin/main", base);
    writeFileSync(
      repo + "/../forge",
      JSON.stringify({
        repo: "github.com/org/demo",
        target: ref,
        base,
        head,
        base_ref: "main",
        draft: false,
        merge_queue: false,
      }),
    );
    const stores = new Set<string>();
    if (stage === "cleanup") t.mock.method(nodeTempTree, "remove", () => false);
    t.after(() => {
      for (const store of stores) rmSync(store, { recursive: true, force: true });
    });
    let interrupted = false;
    const actual = landCheckCmd(args, {
      cwd: repo,
      env,
      exec(request) {
        const store = request.env["GIT_OBJECT_DIRECTORY"];
        if (store !== undefined && request.args.includes("merge-tree")) {
          stores.add(store);
          const answer = spawnUtf8Exec(request);
          if (
            stage !== "locked" ||
            readdirSync(repo + "/..").some((name) => name.includes("lock"))
          ) {
            interrupted = true;
            throw new Defer("interrupted");
          }
          return answer;
        }
        return spawnUtf8Exec(request);
      },
    });
    assert.ok(interrupted);
    assert.equal(stores.size, 1);
    for (const store of stores) assert.equal(existsSync(store), stage === "cleanup");
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.ok(!existsSync(repo + "/../receipt"));
    if (stage === "before") assert.deepEqual(actual, { status: "defer", reason: "interrupted" });
    else {
      assert.equal(actual.status, "handled");
      assert.equal(actual.exitCode, 1);
      assert.ok(actual.stdout.includes(stage === "cleanup" ? "Cannot remove" : "after locking"));
    }
  });
}

void test("a linked worktree keeps generated objects across prune and a read-only store", (t) => {
  const { repo, dir, env, head, base } = makeRepoFixture();
  const store = repo + "/.git/objects";
  const linked = dir + "/linked";
  t.after(() => {
    for (const file of [
      store,
      ...readdirSync(store, { recursive: true, encoding: "utf8" }).map(
        (path) => store + "/" + path,
      ),
    ])
      if (statSync(file).isDirectory()) chmodSync(file, 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  gitAt(repo, ["worktree", "add", "--detach", linked, base]);
  writeFileSync(linked + "/side", "side");
  gitAt(linked, ["add", "side"]);
  gitAt(linked, ["commit", "-qm", "side"]);
  const side = gitAt(linked, ["rev-parse", "HEAD"]);
  for (const readonly of [false, true]) {
    if (readonly)
      for (const path of ["", ...readdirSync(store, { recursive: true, encoding: "utf8" })]) {
        const file = store + "/" + path;
        chmodSync(file, statSync(file).isDirectory() ? 0o500 : 0o400);
      }
    const original = snapshot(repo);
    const work = snapshot(linked);
    const replay = replayObjects(spawnUtf8Exec);
    try {
      const read = rangeSnapshot(
        nodeCheckoutGit({ cwd: linked, env, exec: replay.exec, out: assert.fail }, linked),
      );
      const merged = read(["merge-tree", "--write-tree", head, side]);
      assert.equal(merged.code, 0, merged.stderr);
      // Interleave a real prune between creation and consumption of the tree.
      if (!readonly) gitAt(repo, ["prune", "--expire=now"]);
      const result = read(["cat-file", "blob", merged.text.trim() + ":side"]);
      assert.equal(result.stdout, "side");
    } finally {
      replay.close();
    }
    assert.deepEqual(snapshot(repo), original);
    assert.deepEqual(snapshot(linked), work);
  }
});

void test("a failed alternate setup still removes the temporary store", (t) => {
  const make = nodeTempTree.make.bind(nodeTempTree);
  let directory = "";
  t.mock.method(nodeTempTree, "make", (prefix: string) => {
    directory = make(prefix);
    writeFileSync(directory + "/info", "");
    return directory;
  });
  const replay = replayObjects(({ args }) => {
    assert.equal(args[0], "rev-parse");
    return { kind: "exit", status: 0, stdout: Buffer.from("/objects\n"), stderr: Buffer.alloc(0) };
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
    assert.ok(existsSync(directory));
  } finally {
    replay.close();
  }
  assert.ok(!existsSync(directory));
});
