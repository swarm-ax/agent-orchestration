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
      defers: event === "review-cap",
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
  ...["work", "r-old", "other"].map((name) => ({
    name: `a row under ${name}, which the policy declared before`,
    history: [name],
    ledger: lines(receipt(), round({ repo: name, ref: "#12", ref_identity: undefined })),
    defers: true,
    refused: true,
  })),
  {
    name: "another repository's row beside a policy history without its name",
    history: ["r-old"],
    ledger: lines(receipt(), round({ repo: "other", ref: "#12", ref_identity: undefined })),
  },
  ...["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"].map((field) => ({
    name: `another repository's round with a ${field} of this checkout`,
    history: [],
    ledger: lines(
      receipt(),
      round({ repo: "other", ref: "#12", ref_identity: undefined, [field]: "$HEAD" }),
    ),
    defers: true,
    refused: true,
  })),
  {
    name: "another repository's round over commits this checkout does not hold",
    history: [],
    ledger: lines(
      receipt(),
      round({
        repo: "other",
        ref: "#12",
        ref_identity: undefined,
        base: "1".repeat(40),
        head: "2".repeat(40),
        delta_from: null,
      }),
    ),
  },
  {
    name: "another repository's round with a range that is not an object ID",
    history: [],
    ledger: lines(
      receipt(),
      round({ repo: "other", ref: "#12", ref_identity: undefined, head: "main" }),
    ),
    defers: true,
  },
  {
    name: "a row with a blank repository",
    ledger: lines(receipt(), round({ repo: " ", ref: "#12", ref_identity: undefined })),
    defers: true,
  },
  // Python's `^[\w.-]+\Z` reads each of these as naming no project.
  ...["other\t", "other\u00a0", "oth\u200ber", "other\n", "ot her", "org/other"].map((repo) => ({
    name: `a row whose repository is not a plain name: ${JSON.stringify(repo)}`,
    ledger: lines(receipt(), round({ repo, ref: "#12", ref_identity: undefined })),
    defers: true,
  })),
  ...["#12", "12", "pr-12"].map((label) => ({
    name: `a round whose identity alone names the number, as ${label}`,
    ledger: lines(
      receipt(),
      round({
        ref: "item-x",
        ref_identity: { version: 1, kind: "local", namespace: "r", local_id: label },
      }),
    ),
    defers: true,
  })),
  {
    name: "another repository's round whose identity names the number",
    ledger: lines(
      receipt(),
      round({
        repo: "other",
        ref: "item-x",
        ref_identity: { version: 1, kind: "local", namespace: "other", local_id: "#12" },
      }),
    ),
    defers: true,
  },
  {
    name: "a round whose identity names another number",
    ledger: lines(
      receipt(),
      round({
        ref: "item-x",
        ref_identity: { version: 1, kind: "local", namespace: "r", local_id: "#123" },
      }),
    ),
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
