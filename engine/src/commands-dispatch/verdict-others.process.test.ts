import { assets, lines, receipt, round, runCases } from "./verdict-harness.process.test.ts";

// Which rows under the pull request's number are another item's.
await runCases([
  ...[
    "12",
    "PR-12",
    "pr-012",
    "pr 12",
    "#012",
    "#12",
    "other#12",
    "#12-fix",
    "12-fix",
    "PR-12-b",
  ].flatMap((label) =>
    ["review-round", "review-cap", "select-receipt", "select"].map((event) => ({
      name: `another repository's ${event} under ${label}`,
      ledger: lines(receipt(), {
        event,
        ts: "2026-03-01T11:00:00+00:00",
        repo: "other",
        ref: label,
        run_id: "other-1",
        role: "reviewer",
      }),
    })),
  ),
  {
    name: "another repository's rounds up to the cap",
    ledger: lines(
      receipt(),
      ...[1, 2, 3].map((at) =>
        round({ repo: "other", ref: "#12", run_id: `o${at}`, ref_identity: undefined }),
      ),
    ),
  },
  {
    name: "another repository's row that names this one",
    ledger: lines(receipt(), round({ repo: "other", ref: "r#12", ref_identity: undefined })),
    defers: true,
  },
  {
    name: "another repository's row with the full ref",
    ledger: lines(receipt(), round({ repo: "other", ref_identity: undefined })),
    defers: true,
  },
  {
    name: "another repository's row with an identity",
    ledger: lines(receipt(), round({ repo: "other", ref: "#12" })),
    defers: true,
  },
  {
    name: "this repository under another case",
    ledger: lines(receipt(), round({ repo: "R", ref: "#12", ref_identity: undefined })),
    defers: true,
  },
  {
    name: "a repository name with capitals",
    repoName: "Rx",
    ledger: lines(
      receipt({ repo: "Rx" }),
      round({ repo: "rx", ref: "#12", ref_identity: undefined }),
    ),
    defers: true,
  },
  {
    name: "an alias of this repository",
    ledger: lines(receipt(), round({ repo: "old", ref: "#12", ref_identity: undefined })),
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases: {old: r}"),
    },
    defers: true,
  },
  {
    name: "an identity correction beside another repository's row",
    ledger: lines(receipt(), round({ repo: "other", ref: "#12", ref_identity: undefined }), {
      event: "identity-correction",
    }),
    defers: true,
  },
  {
    name: "the skill's friction signal",
    ledger: lines(receipt(), {
      event: "friction",
      repo: "r",
      ref: "item-12",
      component: "skill:agent-orchestration",
    }),
  },
  {
    name: "a project's friction signal",
    ledger: lines(receipt(), { event: "friction", repo: "r", ref: "#12", component: "project:x" }),
    defers: true,
  },
]);
