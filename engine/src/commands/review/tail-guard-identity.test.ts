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
