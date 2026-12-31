// The read-only proof against Git's own replay: it may stay silent, never disagree.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { git } from "./node-compositor-fixture.test.ts";
import { proven } from "./replay-proof.ts";

type Tree = Record<string, string>;
const text = (name: string, edits: Record<number, string> = {}) =>
  Array.from({ length: 12 }, (_, i) => edits[i] ?? name + String(i)).join("\n") + "\n";
const [a, b] = [text("a"), text("b")];
const top = text("a", { 0: "top" });
const end = text("a", { 11: "end" });

/** Common tree, upstream, patch, whether the replay is clean, and what the reads prove. */
const cases: Record<string, [Tree, Tree, Tree, boolean, boolean | undefined]> = {
  "disjoint executables": [{ "x.sh": a }, { "x.sh": top }, { "x.sh": a, "y.sh": b }, true, true],
  "the same deletion": [{ a, b }, { b, u: "u\n" }, { b }, true, true],
  "separate edits of one file": [{ a }, { a: top }, { a: end }, true, true],
  "the same line edited twice": [{ a }, { a: top }, { a: text("a", { 0: "x" }) }, false, false],
  "two additions of one path": [{ a }, { a, b }, { a, b: end }, false, false],
  "an edit and a deletion": [{ a, b }, { b }, { a: end, b }, false, false],
  "an edit of a file that moved": [{ a }, { z: a }, { a: end }, true, undefined],
  "a deletion of a file that moved": [{ a, b }, { b, z: a }, { b }, false, false],
  "the same move twice": [{ a }, { z: a }, { z: a }, true, undefined],
  "an addition to a directory that moved": [
    { "d/a": a, "d/b": b },
    { "e/a": a, "e/b": b },
    { "d/a": a, "d/b": b, "d/new": "n\n" },
    false,
    false,
  ],
  "an addition below a directory that moved": [
    { "d/a": a },
    { "e/a": a },
    { "d/a": a, "d/s/new": "n\n" },
    true,
    undefined,
  ],
  "a move beside an addition to a directory that stays": [
    { "d/a": a, "d/b": b },
    { "d/b": b, "e/a": a },
    { "d/a": a, "d/b": b, "d/new": "n\n" },
    true,
    true,
  ],
};

void test("plain reads agree with the replay", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "replay-proof-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  git(repo, ["init", "-q"]);
  const env = { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", HOME: repo };
  const read = checkoutGit({ cwd: repo, env });
  const blob = (body: string) => {
    writeFileSync(join(repo, "blob"), body);
    return git(repo, ["hash-object", "-w", "blob"]);
  };
  const commit = (tree: Tree, parent?: string) => {
    git(repo, ["read-tree", "--empty"]);
    for (const [path, body] of Object.entries(tree)) {
      const mode = path.endsWith(".sh") ? "100755" : "100644";
      git(repo, ["update-index", "--add", "--cacheinfo", [mode, blob(body), path].join(",")]);
    }
    const from = parent === undefined ? [] : ["-p", parent];
    return git(repo, ["commit-tree", git(repo, ["write-tree"]), ...from, "-m", "x"]);
  };
  for (const [name, [common, up, patch, clean, proof]] of Object.entries(cases)) {
    const old = commit(common);
    const [base, head] = [commit(up, old), commit(patch, old)];
    const merge = read(["merge-tree", "--write-tree", "--merge-base=" + old, base, head]);
    assert.equal(merge.code === 0, clean, name);
    // Git also names a tree, with its conflict markers, when the replay is not clean.
    const tree = merge.text.split("\n")[0] ?? "";
    const next = { base, head: git(repo, ["commit-tree", tree, "-p", base, "-m", "x"]) };
    assert.equal(proven(read, { base: old, head }, next), proof, name);
    const other = { base, head: commit({ ...up, stray: "s\n" }, base) };
    assert.notEqual(proven(read, { base: old, head }, other), true, name);
  }
  // A driver that these settings pick would decide the content.
  git(repo, ["config", "merge.default", "union"]);
  const old = commit({ a });
  const [base, head] = [commit({ a: top }, old), commit({ a: end }, old)];
  const next = { base, head: commit({ a: text("a", { 0: "top", 11: "end" }) }, base) };
  assert.equal(proven(read, { base: old, head }, next), undefined);
});
