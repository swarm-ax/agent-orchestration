// Rebased histories whose replay the probe cannot model: file modes, deletions and renames.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";

import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

type Row = Record<string, unknown>;
type Edit = Record<string, string | null>;
const text = (name: string, edits: Record<number, string> = {}) =>
  Array.from({ length: 30 }, (_, i) => edits[i] ?? name + String(i)).join("\n") + "\n";
const POLICY = { max_rounds: 40, chain_automatic_merges: false };

function fixture(t: TestContext, options: Row = {}) {
  const policy = JSON.stringify({ ...POLICY, ...options });
  const fx = setup(t, "- Review-options: " + policy + "\n");
  const at = (sha: string) => fx.git("checkout", "-qf", "--detach", sha);
  /** Commit `edit` on `from`. A `.sh` file is executable and null deletes. */
  const change = (from: string, edit: Edit) => {
    at(from);
    for (const [path, body] of Object.entries(edit)) {
      const file = fx.repo + "/" + path;
      mkdirSync(dirname(file), { recursive: true });
      if (body === null) rmSync(file);
      else writeFileSync(file, body);
      fx.git("add", "-A", path);
      if (path.endsWith(".sh")) fx.git("update-index", "--chmod=+x", path);
    }
    fx.git("commit", "-qm", "change");
    return fx.git("rev-parse", "HEAD");
  };
  const pick = (from: string, ...commits: string[]) => {
    at(from);
    fx.git("cherry-pick", ...commits);
    return fx.git("rev-parse", "HEAD");
  };
  const review = (run: string, base: string, head: string, extra: Row = {}): Row => ({
    ...cleanRow(ref, base, head, run),
    ...extra,
  });
  return { ...fx, at, change, pick, review };
}

type Shape = { setup: Edit; patch: Edit; upstream: Edit; rebased?: Edit };
const shapes: Record<string, Shape> = {
  "an executable upstream": {
    setup: { a: "a\n" },
    patch: { p: "p\n" },
    upstream: { "run.sh": "u\n" },
  },
  "an executable patch": {
    setup: { "run.sh": "a\n" },
    patch: { "run.sh": "b\n" },
    upstream: { u: "u\n" },
  },
  "an executable that both sides edit": {
    setup: { "run.sh": text("l") },
    patch: { "run.sh": text("l", { 3: "x" }) },
    upstream: { "run.sh": text("l", { 28: "y" }) },
  },
  "a deletion beside a union merge": {
    setup: { ".gitattributes": "LOG merge=union\n", LOG: text("l"), gone: "g\n" },
    patch: { LOG: text("l", { 29: "x" }) },
    upstream: { LOG: text("l", { 0: "y" }), gone: null },
  },
};
for (const [name, shape] of Object.entries(shapes))
  void test("a rebase over " + name + " keeps the native answers", (t) => {
    const fx = fixture(t);
    const old = fx.change(fx.base, shape.setup);
    const head = fx.change(old, shape.patch);
    const base = fx.change(old, shape.upstream);
    const rebased = fx.pick(base, head);
    const exact = fx.review("exact", base, rebased);
    fx.parity([fx.review("old", old, head)], 0, base, "equivalent patch");
    fx.parity([fx.review("old", old, head), exact], 0, base, "equivalent patch");
    fx.parity([fx.review("old", old, head, findings), exact], 3, base, "review findings: old");
  });

// Git follows these renames, or stops at the deletion, so the reviewed patch does not carry over.
const conflicts: Record<string, Shape> = {
  "a file added to a directory that upstream renamed": {
    setup: { "d/a": text("a"), "d/b": text("b") },
    patch: { "d/new": "n\n" },
    upstream: { "d/a": null, "d/b": null, "e/a": text("a"), "e/b": text("b") },
    rebased: { "d/new": "n\n" },
  },
  "a deletion of a file that upstream renamed": {
    setup: { x: text("x") },
    patch: { x: null, k: "k\n" },
    upstream: { x: null, y: text("x") },
    rebased: { k: "k\n" },
  },
  "an edit of a file that upstream deleted": {
    setup: { z: text("z") },
    patch: { z: text("z", { 3: "x" }) },
    upstream: { z: null },
    rebased: { z: text("z", { 3: "x" }) },
  },
};
for (const [name, shape] of Object.entries(conflicts))
  void test("a rebase of " + name + " answers or defers before a replay", (t) => {
    const fx = fixture(t);
    const old = fx.change(fx.base, shape.setup);
    const head = fx.change(old, shape.patch);
    const base = fx.change(old, shape.upstream);
    const rebased = fx.change(base, shape.rebased ?? {});
    const exact = fx.review("exact", base, rebased);
    fx.parity([fx.review("old", old, head), exact], 0, base, "pass the receipt");
    // The base engine replays and then defers these. Python lands the first one.
    const reason = (rows: Row[]) => fx.native(rows, base).actual;
    assert.deepEqual(reason([fx.review("old", old, head, findings), exact]), {
      status: "defer",
      reason: "review qualification",
    });
    assert.deepEqual(reason([fx.review("old", old, head)]), {
      status: "defer",
      reason: "prior reviewed base",
    });
  });

void test("a full review and its delta rebased over an executable stay native", (t) => {
  const fx = fixture(t);
  const one = fx.change(fx.base, { p: "p\n" });
  const two = fx.change(one, { q: "q\n" });
  const base = fx.change(fx.base, { "run.sh": "u\n" });
  fx.pick(base, one, two);
  const rows = [
    fx.review("one", fx.base, one),
    fx.review("two", fx.base, two, { delta_from: one }),
  ];
  fx.parity(rows, 0, base, "equivalent patch");
});

void test("an automatic merge of a base with an executable stays native", (t) => {
  const fx = fixture(t);
  const head = fx.change(fx.base, { p: "p\n" });
  const base = fx.change(fx.base, { "run.sh": "u\n" });
  fx.at(head);
  fx.git("merge", "-q", "--no-ff", "-m", "merge", base);
  fx.parity([fx.review("one", fx.base, head)], 0, base, "automatic merge");
});

void test("three full reviews over three bases with executables stay native", (t) => {
  const fx = fixture(t, { chain_automatic_merges: true });
  let base = fx.change(fx.base, { "run.sh": "0\n" });
  const patch = fx.change(base, { p: "p\n" });
  const rows = [fx.review("0", base, patch, findings)];
  for (const n of ["1", "2"]) {
    base = fx.change(base, { "run.sh": n + "\n" });
    rows.push(fx.review(n, base, fx.pick(base, patch)));
  }
  fx.parity(rows, 3, base, "review findings: 0");
});

void test("a chain of text-only reviews rebased over an executable reads linearly", (t) => {
  const fx = fixture(t, { text_only_paths: ["docs/"] });
  const heads: string[] = [];
  for (let i = 0; i < 8; i++)
    heads.push(fx.change(heads.at(-1) ?? fx.base, { ["docs/" + String(i) + ".md"]: "text\n" }));
  const base = fx.change(fx.base, { "run.sh": "u\n" });
  const rebased = fx.pick(base, ...heads);
  const rows = heads.map((head, i) => fx.review(String(i), fx.base, head));
  const before = fx.memo.state.hits + fx.memo.state.misses;
  const { actual } = fx.native([...rows, fx.review("exact", base, rebased)], base);
  assert.equal(actual.status, "handled");
  const calls = fx.memo.state.hits + fx.memo.state.misses - before;
  // The base engine asked Git 297 times. One plan per combination of outcomes took thousands.
  assert.ok(calls < 297, String(calls));
});
