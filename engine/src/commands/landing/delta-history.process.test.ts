// Delta histories that land-check answers as Python does: every case in `cases` once deferred with `was`.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

type Row = Record<string, unknown>;
type Fixture = ReturnType<typeof fixture>;
type Case = {
  name: string;
  /** The reason the case deferred with before the port. */
  was: string;
  code: number;
  /** What Python must print, so a case cannot pass for another cause. */
  shows: string;
  options?: Row;
  rows: (fx: Fixture) => Row[];
};

function fixture(t: TestContext, options: Row = {}) {
  const policy = { max_rounds: 6, chain_automatic_merges: false, ...options };
  const fx = setup(t, "- Review-options: " + JSON.stringify(policy) + "\n");
  const review = (run: string, base: string, head: string, extra: Row = {}): Row => ({
    ...cleanRow(ref, base, head, run),
    ...extra,
  });
  const at = (sha: string) => fx.git("checkout", "-q", "--detach", sha);
  const merge = (sha: string) => {
    fx.git("merge", "-q", "--no-ff", sha, "-m", "merge");
    return fx.git("rev-parse", "HEAD");
  };
  /** Commit `text` to `file` on the current head. */
  const edit = (file: string, text: string) => {
    writeFileSync(fx.repo + "/" + file, text);
    fx.git("add", file);
    fx.git("commit", "-qm", "edit");
    return fx.git("rev-parse", "HEAD");
  };
  /** A commit beside the current head, which stays checked out. */
  const beside = (from: string, file: string) => {
    const here = fx.git("rev-parse", "HEAD");
    at(from);
    const sha = fx.commit(file);
    at(here);
    return sha;
  };
  return { ...fx, review, at, merge, edit, beside };
}
const delta = (from: string, ...resolves: string[]) => ({ delta_from: from, resolves });

const cases: Case[] = [
  {
    name: "an unreviewed merge between a finding and a later delta",
    was: "non-descendant delta",
    code: 3,
    shows: "spans unreviewed merge",
    rows: ({ review, base, head, commit, beside, merge }) => {
      const two = commit("a");
      merge(beside(base, "side"));
      const last = commit("b");
      return [
        review("one", base, head, findings),
        review("two", base, two, { delta_from: head }),
        review("last", base, last, delta(two, "one")),
      ];
    },
  },
  {
    name: "an empty delta after two reviews",
    was: "indirect non-linear or empty delta",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit, git }) => {
      const two = commit("a");
      git("commit", "-q", "--allow-empty", "-m", "empty");
      return [
        review("one", base, head),
        review("two", base, two, { delta_from: head }),
        review("last", base, git("rev-parse", "HEAD"), { delta_from: two }),
      ];
    },
  },
  {
    name: "a delta with findings across a merge",
    was: "non-descendant delta",
    code: 3,
    shows: "follow review-round for the findings on this range",
    rows: ({ review, base, head, commit, beside, merge }) => {
      merge(beside(base, "side"));
      const last = commit("b");
      return [
        review("one", base, head),
        review("last", base, last, { ...findings, delta_from: head }),
      ];
    },
  },
  {
    name: "a delta from a commit beside its head",
    was: "non-descendant delta",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit, at }) => {
      at(base);
      const two = commit("amended");
      return [review("one", base, head), review("last", base, two, { delta_from: head })];
    },
  },
  {
    name: "a delta that resolves a finding from a commit beside its head",
    was: "non-descendant delta",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit, at }) => {
      at(base);
      const two = commit("amended");
      return [review("one", base, head, findings), review("last", base, two, delta(head, "one"))];
    },
  },
  {
    name: "two clean deltas to the same head",
    was: "multiple delta destinations",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      return [
        review("one", base, head),
        review("two", base, two, { delta_from: head }),
        review("again", base, two, { delta_from: head }),
      ];
    },
  },
  {
    name: "a clean delta carried by a rebase",
    was: "cross-base delta",
    code: 0,
    shows: "review evidence: equivalent patch",
    rows: ({ review, base, head, commit, git, at }) => {
      const two = commit("a");
      at(base);
      const next = commit("upstream");
      git("cherry-pick", head, two);
      return [
        review("one", base, head),
        review("two", base, two, { delta_from: head }),
        { base: next },
      ];
    },
  },
  {
    name: "a clean delta that an allowed text file follows",
    was: "carried delta",
    code: 0,
    shows: "review evidence: text-only delta",
    options: { text_only_paths: ["doc.md"] },
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      commit("doc.md");
      return [review("one", base, head), review("two", base, two, { delta_from: head })];
    },
  },
  {
    name: "a clean full review after a clean delta history",
    was: "full review over delta history",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit }) => {
      const [two, three] = [commit("a"), commit("b")];
      return [
        review("one", base, head),
        review("two", base, two, { delta_from: head }),
        review("full", base, three),
        review("late", base, two),
      ];
    },
  },
];

for (const { name, was, code, shows, options, rows } of cases)
  void test(`${was}: ${name}`, (t) => {
    const fx = fixture(t, options);
    const all = rows(fx);
    const target = all.at(-1)?.["event"] === undefined ? all.pop() : undefined;
    fx.parity(all, code, typeof target?.["base"] === "string" ? target["base"] : fx.base, shows);
  });

// What still needs Python leaves the call before the lock and before a replay.
const receipt = (base: string, head: string): Row => ({
  event: "implementation",
  role: "implementer",
  repo: "demo",
  model: "alpha",
  ref,
  base,
  head,
});
const defers: { reason: string; name: string; options?: Row; rows: (fx: Fixture) => Row[] }[] = [
  {
    name: "an author receipt on the range of a fix",
    reason: "scoped predecessor qualification",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      return [
        receipt(base, two),
        review("one", base, head, findings),
        review("two", base, two, delta(head, "one")),
        review("last", base, commit("b"), { delta_from: two }),
      ];
    },
  },
  {
    name: "an author receipt that makes Python load the catalog",
    reason: "scoped predecessor qualification",
    rows: ({ review, base, head, commit }) => [
      receipt(base, head),
      review("one", base, head, { role: "reviewer" }),
      review("last", base, commit("a"), { delta_from: head }),
    ],
  },
  {
    name: "a stale review under a text-only allowance",
    reason: "stale delta history",
    options: { text_only_paths: ["docs/"] },
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      commit("b");
      return [review("one", base, head, findings), review("two", base, two, delta(head))];
    },
  },
  {
    name: "a delta whose finding an inner fix resolved",
    reason: "nested delta qualification",
    rows: ({ review, base, head, commit }) => {
      const [two, three, four] = [commit("a"), commit("b"), commit("c")];
      return [
        review("one", base, head),
        review("two", base, two, { ...findings, delta_from: head }),
        review("fix", base, three, delta(two, "two")),
        review("wide", base, four, { delta_from: head }),
      ];
    },
  },
  {
    name: "a finding on the head that one of two deltas resolves",
    reason: "multiple delta destinations",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      return [
        review("one", base, head, findings),
        review("fix", base, two, delta(head, "one")),
        review("last", base, two, { ...findings, delta_from: head }),
      ];
    },
  },
  {
    name: "a finding of an inner range that an automatic merge follows",
    reason: "cross-base delta",
    rows: ({ review, base, head, commit, beside, merge }) => {
      const [two, three] = [commit("a"), commit("b")];
      const last = merge(beside(base, "side"));
      return [
        review("one", base, head),
        review("two", base, two, { delta_from: head }),
        review("three", base, three, { delta_from: two }),
        review("wide", base, last, { delta_from: head }),
        review("late", two, three, findings),
      ];
    },
  },
];
for (const { name, reason, options, rows } of defers)
  void test(`still defers, ${reason}: ${name}`, (t) => {
    const fx = fixture(t, options);
    assert.deepEqual(fx.native(rows(fx)).actual, { status: "defer", reason });
  });

void test("merge chain: a chained merge of a commit that the landing base lacks holds natively", (t) => {
  const fx = fixture(t, { chain_automatic_merges: true });
  const last = fx.merge(fx.beside(fx.base, "side"));
  fx.parity(
    [
      fx.review("one", fx.base, fx.head, findings),
      fx.review("two", fx.base, last, delta(fx.head, "one")),
    ],
    3,
    fx.base,
    "spans unreviewed merge",
  );
});
