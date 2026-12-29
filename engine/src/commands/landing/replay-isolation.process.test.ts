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
// Missing blobs (reachable or offline): no fetch.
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
  const unsigned = run("commit-tree", "HEAD^{tree}", "-p", left, "-p", right, "-m", "manual");
  const raw = run("cat-file", "commit", unsigned) + "\n";
  const signature = "gpgsig -----BEGIN PGP SIGNATURE-----\n \n aaaa\n -----END PGP SIGNATURE-----";
  writeFileSync(dir + "/signed", raw.replace("\n\n", "\n" + signature + "\n\n"));
  const merge = run("hash-object", "-t", "commit", "-w", dir + "/signed");
  run("branch", "manual", merge);
  run("repack", "-ad");
  const marker = dir + "/called";
  const spy = repo + "/.git/hooks/reference-transaction";
  writeFileSync(spy, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o700 });
  const config = (key: string, value: string) => run("config", key, value);
  config("core.fsmonitor", spy);
  config("log.showSignature", "true");
  config("gpg.program", spy);
  function check(root: string, mode: "complete" | "missing") {
    for (const args of [
      ["merge-tree", "--write-tree", left, right],
      ["show", "--remerge-diff", "--no-ext-diff", "--no-textconv", "--format=", merge, "--"],
    ]) {
      const before = snapshot(root);
      const stores = new Set<string>();
      let runs = 0;
      const replay = replayObjects((req) => {
        if (req.args.includes(args[0] ?? "")) {
          runs++;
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
        const answer = read(args);
        assert.equal(answer.code === 0, mode === "complete");
        if (mode === "complete" && args[0] === "merge-tree")
          assert.equal(
            read(["cat-file", "blob", answer.text.trim() + ":x"]).stdout,
            "A\n1\n2\n3\n4\nB\n",
          );
        if (mode === "complete" && args[0] === "show") assert.ok(answer.stdout.includes("-A"));
      } finally {
        replay.close();
      }
      assert.equal(runs, 1);
      assert.equal(stores.size, runs);
      for (const store of stores) assert.ok(!existsSync(store));
      assert.ok(!existsSync(marker));
      assert.deepEqual(snapshot(root), before);
    }
  }
  check(repo, "complete");
  config("merge.unused.driver", spy);
  check(repo, "complete");
  run("config", "--unset", "merge.unused.driver");
  const clone = dir + "/filtered";
  config("uploadpack.allowFilter", "true");
  gitAt(dir, ["clone", "--no-checkout", "--filter=blob:none", "file://" + repo, clone]);
  gitAt(clone, ["config", "remote.origin.uploadpack", spy]);
  check(clone, "missing");
  renameSync(repo, repo + ".offline");
  check(clone, "missing");
  renameSync(repo + ".offline", repo);
});

for (const executable of [true, false]) {
  void test("F7: shared non-UTF-8 bytes survive a rebase, executable=" + executable, (t) => {
    const fx = setup(t, '- Review-options: {"chain_automatic_merges":false}\n');
    writeFileSync(
      fx.env["HOME"] + "/.gitconfig",
      '[filter "lfs"]\n clean = git-lfs clean -- %f\n smudge = git-lfs smudge -- %f\n process = git-lfs filter-process\n required = true\n',
    );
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
for (const stage of ["before", "cleanup", "locked", "driver", "filter"]) {
  void test("range replay stays outside cap patch reads: " + stage, (t) => {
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
    const configured = stage === "driver" || stage === "filter";
    const marker = ledger + ".external";
    // patch-id uses spawnSync outside the injected exec port.
    const bin = repo + "/..";
    writeFileSync(
      bin + "/git",
      `#!/bin/sh
case " $* " in
  *" patch-id "*|*" fetch "*) touch "${marker}"; exit 1;;
esac
PATH="\${PATH#*:}" exec git "$@"
`,
      { mode: 0o700 },
    );
    if (configured) {
      const key = stage === "driver" ? "merge.spy.driver" : "filter.spy.clean";
      git("config", key, "touch " + marker);
      writeFileSync(repo + "/.git/info/attributes", "feat.txt merge=spy filter=spy\n");
    }
    let runs = 0;
    if (stage === "cleanup") t.mock.method(nodeTempTree, "remove", () => false);
    t.after(() => {
      for (const store of stores) rmSync(store, { recursive: true, force: true });
    });
    let interrupted = false;
    const actual = landCheckCmd(args, {
      cwd: repo,
      env: { ...env, PATH: bin + ":" + env["PATH"] },
      exec(request) {
        assert.equal(interrupted, false);
        if (request.args.includes("diff")) assert.ok(!request.args.includes("--binary"));
        const store = request.env["GIT_OBJECT_DIRECTORY"];
        if (store !== undefined && request.args.includes("merge-tree")) {
          runs++;
          assert.equal(request.env["GIT_NO_LAZY_FETCH"], "1");
          assert.equal(request.env["GIT_ALLOW_PROTOCOL"], "");
          stores.add(store);
          const answer = spawnUtf8Exec(request);
          if (
            !configured &&
            (stage !== "locked" || readdirSync(repo + "/..").some((name) => name.includes("lock")))
          ) {
            interrupted = true;
            throw new Defer("interrupted");
          }
          return answer;
        }
        return spawnUtf8Exec(request);
      },
    });
    assert.ok(!existsSync(marker));
    if (configured) {
      assert.ok(runs > 0);
      assert.equal(actual.status, "handled");
      assert.equal(actual.exitCode, 0);
      assert.ok(existsSync(repo + "/../receipt"));
      return;
    }
    if (stage !== "locked") assert.equal(runs, 1);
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

void test("a filter on one side preserves the receipt on both attempts", (t) => {
  const fx = setup(t, '- Review-options: {"chain_automatic_merges":false}\n');
  fx.git("checkout", "-q", "--detach", fx.base);
  const base = fx.commit("upstream");
  fx.git("cherry-pick", fx.head);
  const tip = fx.git("rev-parse", "HEAD");
  const marker = fx.ledger + ".filter";
  fx.git("config", "filter.spy.clean", "touch " + marker);
  writeFileSync(fx.repo + "/.git/info/attributes", "feat.txt filter=spy\n");
  for (let attempt = 0; attempt < 2; attempt++) {
    const { actual } = fx.native([fx.first, cleanRow(ref, base, tip, "exact")], base);
    assert.equal(actual.status, "handled");
    assert.equal(actual.exitCode, 0);
    assert.ok(existsSync(fx.repo + "/../receipt"));
  }
  assert.ok(!existsSync(marker));
});

// Git creates and unlinks merge scratch files in the checkout for a custom
// driver. Its directory timestamps change even on main. Keep the strict
// inventory in the history probe and check the existing calls separately.
void test("an active driver keeps the base receipt and call count on both attempts", (t) => {
  const fx = setup(t, '- Review-options: {"chain_automatic_merges":false}\n');
  const { repo, git, ledger } = fx;
  const edit = (from: string, first: string, last: string, exe = false) => {
    git("checkout", "-qf", "--detach", from);
    writeFileSync(repo + "/d.lock", first + "\n1\n2\n3\n4\n" + last + "\n");
    git("add", "d.lock");
    if (exe) {
      writeFileSync(repo + "/p.sh", "p");
      git("add", "p.sh");
      git("update-index", "--chmod=+x", "p.sh");
    }
    git("commit", "-qm", "edit");
    return git("rev-parse", "HEAD");
  };
  const old = edit(fx.base, "a", "b");
  const head = edit(old, "a", "B", true);
  const base = edit(old, "A", "b");
  const tip = edit(base, "A", "B", true);
  writeFileSync(
    fx.env["HOME"] + "/.gitconfig",
    '[merge "spy"]\n driver = echo merge >> ../ledger.jsonl.calls\n',
  );
  writeFileSync(repo + "/.git/info/attributes", "d.lock merge=spy\n");
  git("update-ref", "refs/remotes/origin/main", base);
  const rows = [cleanRow(ref, old, head, "old"), cleanRow(ref, base, tip, "exact")];
  for (let attempt = 0; attempt < 2; attempt++) {
    writeFileSync(ledger + ".calls", "");
    const before = snapshot(repo);
    const { actual } = fx.native(rows, base);
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    assert.equal(actual.exitCode, 0);
    assert.ok(existsSync(repo + "/../receipt"));
    assert.equal(readFileSync(ledger + ".calls", "utf8"), "merge\nmerge\n");
    if (attempt) assert.deepEqual(snapshot(repo), before);
  }
});
