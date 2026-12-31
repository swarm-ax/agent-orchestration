// Findings that a delta history inherits or contains. Every parity case once deferred with `was`.
import { defersAll, delta, findings, parity, receipt } from "./delta-fixture.process.test.ts";

parity([
  {
    name: "a nested fix without an author receipt clears nothing",
    was: "nested delta qualification",
    code: 3,
    shows: "--resolves two",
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
    name: "a nested delta recorded after the finding it does not name",
    was: "nested delta qualification",
    code: 3,
    shows: "--resolves two",
    rows: ({ review, base, head, commit }) => {
      const [two, three, four] = [commit("a"), commit("b"), commit("c")];
      return [
        review("one", base, head),
        review("two", base, two, { ...findings, delta_from: head }),
        review("other", base, two, { ...findings, delta_from: head }),
        review("fix", base, three, delta(two, "other")),
        review("wide", base, four, { delta_from: head }),
      ];
    },
  },
  {
    name: "a nested fix followed by an automatic merge",
    was: "indirect non-linear or empty delta",
    code: 3,
    shows: "spans unreviewed merge",
    rows: ({ review, base, head, commit, beside, merge }) => {
      const [two, three] = [commit("a"), commit("b")];
      const last = merge(beside(base, "side"));
      return [
        review("one", base, head),
        review("two", base, two, { ...findings, delta_from: head }),
        review("fix", base, three, delta(two, "two")),
        review("wide", base, last, { delta_from: head }),
      ];
    },
  },
  {
    name: "a finding on a head inside the range but outside the deltas",
    was: "finding outside delta history",
    code: 3,
    shows: "review findings: early",
    rows: ({ review, base, head, commit }) => {
      const [two, three] = [commit("a"), commit("b")];
      return [
        review("one", base, two),
        review("last", base, three, { delta_from: two }),
        review("early", base, head, findings),
      ];
    },
  },
  {
    name: "a finding on a head that the range dropped",
    was: "finding outside delta history",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit, beside }) => {
      const gone = beside(base, "gone");
      return [
        review("one", base, head),
        review("gone", base, gone, findings),
        review("last", base, commit("a"), { delta_from: head }),
      ];
    },
  },
  {
    name: "a finding inside a delta that has findings itself",
    was: "contained recovery target",
    code: 3,
    shows: "--resolves last",
    rows: ({ review, base, head, commit }) => {
      const [two, three] = [commit("a"), commit("b")];
      return [
        review("one", base, head),
        review("two", base, two, { ...findings, delta_from: head }),
        review("last", base, three, { ...findings, delta_from: head }),
      ];
    },
  },
  {
    name: "a delta with findings and no reviewed predecessor",
    was: "blocking delta without coverage",
    code: 3,
    shows: "--resolves last",
    rows: ({ review, base, head, commit }) => [
      review("last", base, commit("a"), { ...findings, delta_from: head }),
    ],
  },
  {
    name: "a full review beside a delta that misses a finding",
    was: "multiple delta destinations",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      return [
        review("one", base, head, findings),
        review("last", base, two, { delta_from: head }),
        review("full", base, two),
      ];
    },
  },
  {
    name: "a delta with findings beside one that resolves neither",
    was: "multiple delta destinations",
    code: 3,
    shows: "review findings: other",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      return [
        review("one", base, head, findings),
        review("other", base, two, { ...findings, ...delta(head) }),
        review("last", base, two, { delta_from: head }),
      ];
    },
  },
  {
    name: "a delta that another base carries",
    was: "cross-base delta",
    code: 3,
    shows: "review findings: other",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      return [
        review("one", base, head),
        review("last", base, two, { delta_from: head }),
        review("other", head, two, findings),
      ];
    },
  },
  {
    name: "a clean delta on the same range as another base",
    was: "cross-base delta",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit }) => {
      const [two, three] = [commit("a"), commit("b")];
      return [
        review("one", base, head),
        review("inner", head, two, findings),
        review("fix", head, three, delta(two, "inner")),
        review("last", base, three, { delta_from: head }),
      ];
    },
  },
  {
    name: "a delta whose head the branch left behind",
    was: "stale delta history",
    code: 3,
    shows: "review evidence: stale",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      commit("b");
      return [
        review("one", base, head, findings),
        review("two", base, two, delta(head, "one")),
        review("late", base, two, findings),
      ];
    },
  },
  {
    name: "a stale delta whose branch only added an empty commit",
    was: "stale delta history",
    code: 3,
    shows: "review evidence: stale",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      commit("b");
      return [review("one", base, head, findings), review("two", base, two, { delta_from: head })];
    },
  },
  {
    name: "a finding without a run on the reviewed range",
    was: "missing delta run",
    code: 3,
    shows: "follow review-round",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      return [
        review("one", base, head),
        review("last", base, two, { delta_from: head }),
        review("", base, two, findings),
      ];
    },
  },
  {
    name: "a delta carried by a rebase",
    was: "cross-base delta",
    code: 0,
    shows: "review evidence: equivalent patch",
    rows: ({ review, base, head, commit, git, at }) => {
      const two = commit("a");
      at(base);
      const next = commit("upstream");
      git("cherry-pick", head, two);
      return [
        review("one", base, head, findings),
        review("two", base, two, delta(head, "one")),
        { base: next },
      ];
    },
  },
  {
    name: "a delta carried by a rebase that leaves its finding open",
    was: "cross-base delta",
    code: 3,
    shows: "--resolves one",
    rows: ({ review, base, head, commit, git, at }) => {
      const two = commit("a");
      at(base);
      const next = commit("upstream");
      git("cherry-pick", head, two);
      return [
        review("one", base, head, findings),
        review("two", base, two, { delta_from: head }),
        { base: next },
      ];
    },
  },
  {
    name: "two deltas to the same head",
    was: "multiple delta destinations",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit }) => {
      const two = commit("a");
      return [
        review("one", base, head, findings),
        review("fix", base, two, delta(head, "one")),
        review("again", base, two, delta(head, "one")),
      ];
    },
  },
  {
    name: "a finding on the head that one of two deltas resolves",
    was: "multiple delta destinations",
    code: 3,
    shows: "--resolves last",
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
    name: "a full review after a delta history",
    was: "full review over delta history",
    code: 0,
    shows: "pass the receipt",
    rows: ({ review, base, head, commit }) => {
      const [two, three] = [commit("a"), commit("b")];
      return [
        review("one", base, head, findings),
        review("two", base, two, delta(head, "one")),
        review("full", base, three),
        review("late", base, two, {}),
      ];
    },
  },
  {
    name: "a finding recorded after the full review of a wider range",
    was: "full review over delta history",
    code: 3,
    shows: "review findings: late",
    rows: ({ review, base, head, commit }) => {
      const [two, three] = [commit("a"), commit("b")];
      return [
        review("one", base, head, findings),
        review("two", base, two, delta(head, "one")),
        review("full", base, three),
        review("late", base, two, findings),
      ];
    },
  },
]);

defersAll([
  {
    name: "a nested fix followed by a merge that a person resolved",
    reason: "nested delta qualification",
    rows: ({ review, base, head, commit, edit, git, at }) => {
      const [two, three] = [commit("a"), edit("shared", "ours\n")];
      at(base);
      const side = edit("shared", "theirs\n");
      at(three);
      git("merge", "-q", "--no-ff", "-X", "ours", side, "-m", "merge");
      const last = git("rev-parse", "HEAD");
      return [
        review("one", base, head),
        review("two", base, two, { ...findings, delta_from: head }),
        review("fix", base, three, delta(two, "two")),
        review("wide", base, last, { delta_from: head }),
      ];
    },
  },
  {
    name: "a later review inside the range that a scoped full review follows",
    reason: "scoped contained finding",
    rows: ({ review, base, head, commit }) => {
      const [two, three] = [commit("a"), commit("b")];
      return [
        receipt(base, three),
        review("one", base, head, { family: "a" }),
        review("last", base, three, { delta_from: head, family: "a" }),
        review("late", head, two, findings),
        review("full", base, three, { family: "a" }),
      ];
    },
  },
  {
    name: "a nested fix that also belongs to the chain",
    reason: "nested delta qualification",
    rows: ({ review, base, head, commit }) => {
      const [two, three, four] = [commit("a"), commit("b"), commit("c")];
      return [
        review("one", base, head),
        review("two", base, two, { ...findings, delta_from: head }),
        review("fix", base, three, delta(two, "two")),
        review("chain", base, four, { delta_from: three }),
        review("wide", base, four, { delta_from: head }),
      ];
    },
  },
  {
    name: "a finding of an inner range that an automatic merge follows",
    reason: "inherited merge recovery",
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
]);
