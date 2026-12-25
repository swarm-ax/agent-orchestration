import assert from "node:assert/strict";
import { test } from "node:test";

import { createInvalidates } from "./entry-e1.ts";

const PR42 = createInvalidates({
  targetRepos: ["my-repo"],
  aliases: new Map([["old-repo", "my-repo"]]),
  targetRefs: ["github.com/org/my-repo#42"],
  linkedIssues: ["github.com/org/tracker#77"],
  targetRunIds: ["run-observed-1"],
});

void test("R2 F1: same-repo row with local, unverified, missing-kind, or malformed ref_identity invalidates", () => {
  const mustInvalidate = [
    {
      event: "review-round",
      repo: "my-repo",
      ref: "PR-8",
      ref_identity: {
        version: 1,
        kind: "local",
        namespace: "my-repo",
        local_id: "PR-8",
        external: "unverified",
      },
    },
    {
      event: "review-round",
      repo: "my-repo",
      ref: "#8",
      ref_identity: {
        version: 1,
        kind: "unverified",
        item_kind: "unknown",
        item_id: "8",
        claim: "",
      },
    },
    {
      event: "review-round",
      repo: "my-repo",
      ref: "feat/x",
      ref_identity: { version: 1, kind: "local", local_id: "feat/x" },
    },
    { event: "review-round", repo: "my-repo", ref: "#8", ref_identity: {} },
    { event: "review-round", repo: "my-repo", ref: "#8", ref_identity: { kind: 5 } },
    { event: "review-round", repo: "my-repo", ref: "#8", ref_identity: { kind: "unknown" } },
    {
      event: "review-round",
      repo: "old-repo",
      ref: "PR-8",
      ref_identity: { kind: "local", local_id: "PR-8" },
    },
  ];
  for (const row of mustInvalidate) assert.equal(PR42(row), true, JSON.stringify(row));

  // Verified forge ref_identity with disjoint number in same repo stays irrelevant (false)
  const verifiedDisjoint = [
    {
      event: "review-round",
      repo: "my-repo",
      ref: "github.com/org/my-repo#99",
      ref_identity: {
        version: 1,
        kind: "pr",
        authority: "github.com",
        repo_path: "org/my-repo",
        item_id: "99",
      },
    },
    {
      event: "review-round",
      repo: "my-repo",
      ref: "github.com/org/my-repo#99",
      ref_identity: {
        version: 1,
        kind: "issue",
        authority: "github.com",
        repo_path: "org/my-repo",
        item_id: "99",
      },
    },
    {
      event: "review-round",
      repo: "my-repo",
      ref: "github.com/org/my-repo#99",
      ref_identity: {
        version: 1,
        kind: "forge",
        authority: "github.com",
        path: "org/my-repo",
        item_id: "99",
      },
    },
  ];
  for (const row of verifiedDisjoint) assert.equal(PR42(row), false, JSON.stringify(row));
});

void test("R2 F2: non-numeric linkedIssues makes target ambiguous in same repo", () => {
  const inv = createInvalidates({
    targetRepos: ["my-repo"],
    targetRefs: ["#7"],
    linkedIssues: ["feat/issue"],
  });
  assert.equal(inv({ event: "review-round", repo: "my-repo", ref: "#8" }), true);
  assert.equal(inv({ event: "review-round", repo: "my-repo", ref: "PR-8" }), true);
  // Disjoint other repo with different number stays false
  assert.equal(inv({ event: "review-round", repo: "other-repo", ref: "#8" }), false);
});

void test("R2 F3: non-string elements in row.linked_issues fail closed", () => {
  assert.equal(
    PR42({ event: "review-round", repo: "other-repo", ref: "#99", linked_issues: [7] }),
    true,
  );
  assert.equal(
    PR42({
      event: "review-round",
      repo: "other-repo",
      ref: "#99",
      linked_issues: [{ item_id: "7" }],
    }),
    true,
  );
  assert.equal(PR42({ event: "board-nudge", linked_issues: [7] }), true);
});

void test("R2 F4: host/repo#N requires a dot in host segment (rejects feat/x#8 and pr/8#9)", () => {
  assert.equal(PR42({ event: "review-round", repo: "my-repo", ref: "feat/x#8" }), true);
  assert.equal(PR42({ event: "review-round", repo: "my-repo", ref: "pr/8#9" }), true);
  assert.equal(
    PR42({ event: "review-round", repo: "my-repo", ref: "github.com/org/my-repo#99" }),
    false,
  );
  assert.equal(
    PR42({ event: "review-round", repo: "my-repo", ref: "forge.example:8443/team/app#99" }),
    false,
  );
});

void test("E1b: any-repo normalized ref matching and non-numeric substring matching", () => {
  const localX = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["feat/x"] });
  const localX2 = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["feat/x2"] });
  const mixed = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["item-7"] });
  const mixedIssue = createInvalidates({
    targetRepos: ["my-repo"],
    targetRefs: ["#7"],
    linkedIssues: ["feat/issue"],
  });

  // Same local ref across another repo (exact, case-folded, cleaned, ref_identity, linked_issues)
  const crossExact = [
    { event: "review-round", repo: "other-repo", ref: "feat/x" },
    { event: "review-round", repo: "other-repo", ref: "FEAT/X" },
    { event: "review-round", repo: "other-repo", ref: "feat-x" },
    {
      event: "review-round",
      repo: "other-repo",
      ref: "unrelated",
      ref_identity: { kind: "local", local_id: "feat/x" },
    },
    {
      event: "review-round",
      repo: "other-repo",
      ref: "unrelated",
      linked_issues: ["feat/x"],
    },
  ];
  for (const row of crossExact) assert.equal(localX(row), true, JSON.stringify(row));

  // Substring containment across another repo when target is not strictly numeric (both directions)
  assert.equal(localX({ event: "review-round", repo: "other-repo", ref: "feat/x2" }), true);
  assert.equal(localX({ event: "review-round", repo: "other-repo", ref: "FEAT/X2" }), true);
  assert.equal(
    localX({
      event: "review-round",
      repo: "other-repo",
      ref: "unrelated",
      ref_identity: { kind: "local", local_id: "feat/x2" },
    }),
    true,
  );
  assert.equal(
    localX({ event: "review-round", repo: "other-repo", ref: "u", linked_issues: ["feat/x2"] }),
    true,
  );
  assert.equal(localX2({ event: "review-round", repo: "other-repo", ref: "feat/x" }), true);
  assert.equal(mixed({ event: "review-round", repo: "other-repo", ref: "item-70" }), true);
  assert.equal(
    mixedIssue({ event: "review-round", repo: "other-repo", ref: "feat/issue-2" }),
    true,
  );

  // Truncated 64-char cleanRef collision across another repo
  const longBase = `feat/${"a".repeat(70)}`;
  const longInv = createInvalidates({ targetRepos: ["my-repo"], targetRefs: [longBase] });
  assert.equal(
    longInv({ event: "review-round", repo: "other-repo", ref: `${longBase}-alt` }),
    true,
  );

  // Disjoint local refs across repos remain false
  assert.equal(localX({ event: "review-round", repo: "other-repo", ref: "feat/alpha" }), false);
  assert.equal(localX({ event: "review-round", repo: "other-repo", ref: "PR-99" }), false);

  // Strictly numeric target does NOT substring-match PR-42 against PR-420 across repos
  const num42 = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["PR-42"] });
  assert.equal(num42({ event: "review-round", repo: "other-repo", ref: "PR-420" }), false);
  assert.equal(num42({ event: "review-round", repo: "other-repo", ref: "#420" }), false);
});

void test("E1b: legacy_item_refs fails closed when active and stays normal when empty", () => {
  const activeConfigs: unknown[] = [
    new Map([["old", "new"]]),
    { "github.com/org/my-repo#42": ["PR-42"] },
    ["PR-42"],
    "PR-42",
    true,
    1,
  ];
  for (const legacyItemRefs of activeConfigs) {
    const inv = createInvalidates({
      targetRepos: ["my-repo"],
      targetRefs: ["github.com/org/my-repo#42"],
      legacyItemRefs,
    });
    assert.equal(inv({ event: "usage", tokens: 1 }), true, JSON.stringify(legacyItemRefs));
    assert.equal(
      inv({ event: "review-round", repo: "other-repo", ref: "#99" }),
      true,
      JSON.stringify(legacyItemRefs),
    );
  }
  const inactiveConfigs: unknown[] = [undefined, null, false, new Map(), {}, [], "", "   "];
  for (const legacyItemRefs of inactiveConfigs) {
    const inv = createInvalidates({
      targetRepos: ["my-repo"],
      targetRefs: ["github.com/org/my-repo#42"],
      legacyItemRefs,
    });
    assert.equal(inv({ event: "usage", tokens: 1 }), false, JSON.stringify(legacyItemRefs));
    assert.equal(
      inv({ event: "review-round", repo: "other-repo", ref: "#99" }),
      false,
      JSON.stringify(legacyItemRefs),
    );
  }
});

void test("E1b: amendment and parent-witness fields fail closed", () => {
  const mustInvalidate = [
    { event: "review-round", repo: "other-repo", ref: "#99", parent_row_id: "sha256:abc" },
    { event: "review-round", repo: "other-repo", ref: "#99", amendment_of: "sha256:def" },
    { event: "review-round", repo: "other-repo", ref: "#99", amends: "sha256:123" },
    { event: "review-round", repo: "other-repo", ref: "#99", parent_digest: "deadbeef" },
    { event: "review-round", repo: "other-repo", ref: "#99", parent_conflict: true },
    { event: "review-round", repo: "other-repo", ref: "#99", parent_conflict: 1 },
    { event: "review-round", repo: "other-repo", ref: "#99", parent_conflict: "conflict" },
    { event: "review-round", repo: "other-repo", ref: "#99", parent_row_id: 123 },
    { event: "board-nudge", parent_row_id: "sha256:abc" },
    { event: "stalled-tick", amendment_of: "sha256:def" },
    { event: "runtime-evidence", parent_conflict: true },
  ];
  for (const row of mustInvalidate) assert.equal(PR42(row), true, JSON.stringify(row));

  // Absent, null, false, empty/whitespace text fields, and false/0/"" conflict do NOT invalidate
  const benign = {
    event: "review-round",
    repo: "other-repo",
    ref: "#99",
    parent_row_id: "",
    amendment_of: "   ",
    amends: null,
    parent_digest: false,
    parent_conflict: false,
  };
  assert.equal(PR42(benign), false);
  assert.equal(
    PR42({ event: "review-round", repo: "other-repo", ref: "#99", parent_conflict: 0 }),
    false,
  );
  assert.equal(
    PR42({ event: "review-round", repo: "other-repo", ref: "#99", parent_conflict: "" }),
    false,
  );
});

void test("E1b: empty or unresolved targetRepos fail closed", () => {
  const unresolved: readonly (readonly string[])[] = [
    [],
    [""],
    ["   "],
    ["/"],
    ["."],
    [".."],
    ["unknown"],
    ["", "   ", "."],
  ];
  for (const targetRepos of unresolved) {
    const inv = createInvalidates({
      targetRepos,
      targetRefs: ["github.com/org/my-repo#42"],
    });
    assert.equal(inv({ event: "usage", tokens: 1 }), true, JSON.stringify(targetRepos));
    assert.equal(
      inv({ event: "review-round", repo: "other-repo", ref: "#99" }),
      true,
      JSON.stringify(targetRepos),
    );
  }
  // Trailing slash still resolves cleanly
  const trailing = createInvalidates({
    targetRepos: ["my-repo/"],
    targetRefs: ["github.com/org/my-repo#42"],
  });
  assert.equal(trailing({ event: "review-round", repo: "other-repo", ref: "#99" }), false);
});

void test("E1b: percent escapes in target or row refs fail closed", () => {
  const badTargets = [
    { targetRepos: ["my-repo"], targetRefs: ["%2342"] },
    { targetRepos: ["my-repo"], targetRefs: ["feat%2Fx"] },
    { targetRepos: ["my-repo"], targetRefs: ["#42"], linkedIssues: ["%2377"] },
  ];
  for (const target of badTargets) {
    const inv = createInvalidates(target);
    assert.equal(inv({ event: "usage", tokens: 1 }), true, JSON.stringify(target));
    assert.equal(
      inv({ event: "review-round", repo: "other-repo", ref: "#99" }),
      true,
      JSON.stringify(target),
    );
  }

  const badRows = [
    { event: "review-round", repo: "other-repo", ref: "%2399" },
    { event: "review-round", repo: "other-repo", ref: "feat%2Fx" },
    {
      event: "review-round",
      repo: "other-repo",
      ref: "#99",
      ref_identity: { kind: "forge", item_id: "%39%39" },
    },
    {
      event: "review-round",
      repo: "other-repo",
      ref: "#99",
      ref_identity: { kind: "local", local_id: "x%20y" },
    },
    {
      event: "review-round",
      repo: "other-repo",
      ref: "#99",
      ref_identity: { kind: "forge", claim: "%2399" },
    },
    {
      event: "review-round",
      repo: "other-repo",
      ref: "#99",
      ref_identity: { kind: "forge", ref: "github.com/a/b%2399" },
    },
    {
      event: "review-round",
      repo: "other-repo",
      ref: "#99",
      ref_identity: { kind: "forge", repo: "org%2Frepo" },
    },
    { event: "review-round", repo: "other-repo", ref: "#99", linked_issues: ["%2399"] },
    { event: "board-nudge", repo: "other-repo", ref: "%2399" },
  ];
  for (const row of badRows) assert.equal(PR42(row), true, JSON.stringify(row));
});

void test("E1b: review_run and row.resolves matching and malformed resolves fail closed", () => {
  const mustInvalidate = [
    { event: "review-round", repo: "other-repo", ref: "#99", review_run: "run-observed-1" },
    { event: "review-round", repo: "other-repo", ref: "#99", review_run: "run%2Dobserved-1" },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: ["run-observed-1"] },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: ["run%2Dobserved-1"] },
    { event: "board-nudge", resolves: ["run-observed-1"] },
    // Malformed resolves -> fail closed even for unrelated run ids
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: "run-other" },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: ["other", 123] },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: [{}] },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: [null] },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: {} },
    { event: "stalled-tick", resolves: "bad" },
  ];
  for (const row of mustInvalidate) assert.equal(PR42(row), true, JSON.stringify(row));

  // Malformed resolves fails closed even when targetRunIds is empty
  const noRuns = createInvalidates({
    targetRepos: ["my-repo"],
    targetRefs: ["github.com/org/my-repo#42"],
  });
  assert.equal(
    noRuns({ event: "review-round", repo: "other-repo", ref: "#99", resolves: ["x", 7] }),
    true,
  );

  // Disjoint review_run / resolves / empty / null stay irrelevant
  const disjoint = [
    { event: "review-round", repo: "other-repo", ref: "#99", review_run: "other-run" },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: ["other-run"] },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: [] },
    { event: "review-round", repo: "other-repo", ref: "#99", resolves: null },
  ];
  for (const row of disjoint) assert.equal(PR42(row), false, JSON.stringify(row));
});

void test("E1b regression: truly disjoint numeric items across repos stay false", () => {
  assert.equal(
    PR42({ event: "review-round", repo: "other-repo", ref: "github.com/org/other-repo#99" }),
    false,
  );
  assert.equal(PR42({ event: "review-round", repo: "other-repo", ref: "#100" }), false);
  assert.equal(PR42({ event: "review-round", repo: "other-repo", ref: "PR-101" }), false);
  assert.equal(
    PR42({
      event: "review-round",
      repo: "other-repo",
      ref: "github.com/org/other-repo#99",
      ref_identity: {
        version: 1,
        kind: "pr",
        authority: "github.com",
        repo_path: "org/other-repo",
        item_id: "99",
      },
      review_run: "other-run",
      resolves: ["prev-other-run"],
    }),
    false,
  );
});

void test("E1b R1 F1: target with no ref and no number fails closed", () => {
  const noRefTargets = [
    { targetRepos: ["my-repo"] },
    { targetRepos: ["my-repo"], targetRefs: ["  "] },
    { targetRepos: ["my-repo"], targetRunIds: ["run-1"] },
  ];
  for (const target of noRefTargets) {
    const inv = createInvalidates(target);
    assert.equal(inv({ event: "usage", tokens: 1 }), true, JSON.stringify(target));
    assert.equal(
      inv({ event: "review-round", repo: "other", ref: "#99" }),
      true,
      JSON.stringify(target),
    );
  }
  const numOnly = createInvalidates({ targetRepos: ["my-repo"], targetNums: [42] });
  assert.equal(numOnly({ event: "review-round", repo: "other", ref: "#99" }), false);
});

void test("E1b R1 F2: non-numeric ref_identity.item_id matches local ref keys across repos", () => {
  const localX = createInvalidates({ targetRepos: ["my-repo"], targetRefs: ["feat/x"] });
  assert.equal(
    localX({
      event: "review-round",
      repo: "other-repo",
      ref: "other-y",
      ref_identity: { item_id: "feat/x" },
    }),
    true,
  );
  assert.equal(
    localX({
      event: "review-round",
      repo: "other-repo",
      ref: "other-y",
      ref_identity: { item_id: "feat/x2" },
    }),
    true,
  );
  assert.equal(
    PR42({
      event: "review-round",
      repo: "other-repo",
      ref: "other-y",
      ref_identity: { item_id: "99" },
    }),
    false,
  );
});
