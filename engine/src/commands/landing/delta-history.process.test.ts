// Delta histories on one chain. Every parity case once deferred with `was`.
import { defersAll, delta, findings, parity, receipt } from "./delta-fixture.process.test.ts";

parity([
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
]);

defersAll([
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
    name: "a chained merge of a commit that the landing base lacks",
    reason: "merge chain",
    options: { chain_automatic_merges: true },
    rows: ({ review, base, head, beside, merge }) => {
      const last = merge(beside(base, "side"));
      return [review("one", base, head, findings), review("two", base, last, delta(head, "one"))];
    },
  },
]);
