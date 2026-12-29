import { cleanRef } from "../projection/clean-ref.ts";
import {
  flags,
  identity,
  lines,
  receipt,
  ref,
  round,
  rounds,
  runCases,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const handedOff = { _AO_HANDED_OFF: "1" };
const imp = (over: Fields = {}): Fields => receipt({ role: "implementer", ...over });
const localId = (local: string, repo = "r"): Fields => ({
  version: 1,
  kind: "local",
  namespace: repo,
  local_id: local,
});
const unverifiedId = (itemId: string, claim = ""): Fields => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: itemId,
  claim,
});
const issueId = (repoPath = "o/r", itemId = "12"): Fields => ({
  version: 1,
  authority: "github.com",
  repo_path: repoPath,
  kind: "issue",
  item_id: itemId,
  proof: { fetch: `github.com/${repoPath}`, route: "issues" },
});
const prId = (repoPath: string, itemId: string, proof?: Fields): Fields => ({
  version: 1,
  authority: "github.com",
  repo_path: repoPath,
  kind: "pr",
  item_id: itemId,
  proof: proof ?? { fetch: `github.com/${repoPath}` },
});
const entry = (event: string, over: Fields = {}): Fields => ({
  event,
  ts: "2026-03-01T11:00:00+00:00",
  repo: "r",
  ref: cleanRef(ref),
  run_id: "other-1",
  role: "reviewer",
  ...over,
});

const deferGuards: Case[] = [
  {
    name: "other-repo unverified row holding a commit of this checkout defers",
    history: [],
    ledger: lines(
      receipt(),
      entry("select", {
        repo: "other",
        ref: "#12",
        head: "$HEAD",
        ref_identity: unverifiedId("12", ""),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "other-repo unverified row under previously declared Repo-name defers",
    history: ["other"],
    ledger: lines(
      receipt(),
      entry("select", {
        repo: "other",
        ref: "#12",
        ref_identity: unverifiedId("12", ""),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "other-repo forge row pointing at this checkout's remote defers",
    ledger: lines(
      receipt(),
      round({ repo: "other", ref: "github.com/o/r#12", ref_identity: identity }),
    ),
    defers: true,
    refused: true,
    env: handedOff,
  },
  {
    name: "other-repo legacy gh-cleaned matching this checkout's cleaned path defers",
    ledger: lines(receipt(), entry("select", { repo: "other", ref: "github.com-o-r#12" })),
    defers: true,
    env: handedOff,
  },
  {
    name: "other-repo unverified row whose claim names this repo defers",
    ledger: lines(
      receipt(),
      entry("select", {
        repo: "other",
        ref: "#12",
        ref_identity: unverifiedId("12", "r"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "same-repo local implementation row defers for plan transfer safety",
    ledger: lines(
      receipt(),
      entry("implementation", {
        ref: "12-fix",
        role: "implementer",
        ref_identity: localId("12-fix"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "same-repo review-round with issue-flattened ref defers",
    ledger: lines(
      receipt(),
      round({ ref: "https-github.com-o-r-issues-12", ref_identity: issueId() }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "three same-repo review-rounds with reordered identity keys still hit the cap",
    ledger: lines(
      receipt(),
      ...[0, 1, 2].map((at) =>
        round({
          ref: cleanRef(ref),
          run_id: `reord-${at}`,
          round: at + 1,
          outcome: "findings",
          ref_identity: {
            proof: { fetch: "github.com/o/r" },
            item_id: "12",
            kind: "pr",
            repo_path: "o/r",
            authority: "github.com",
            version: 1,
          },
        }),
      ),
    ),
    env: handedOff,
  },
  {
    name: "same-repo review-cap with issue-flattened ref defers",
    ledger: lines(
      receipt(),
      entry("review-cap", {
        ref: "https-github.com-o-r-issues-12",
        decision: "final-review",
        role: undefined,
        ref_identity: issueId(),
      }),
    ),
    defers: true,
    refused: true,
    env: handedOff,
  },
  {
    name: "same-repo local row with external unverified flag defers",
    ledger: lines(
      receipt(),
      entry("select", {
        ref: "PR-12",
        ref_identity: { ...localId("PR-12"), external: "unverified" },
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "same-repo row with amendment_of defers",
    ledger: lines(
      receipt(),
      entry("select", {
        ref: "12-fix",
        amendment_of: "deadbeef",
        ref_identity: localId("12-fix"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "same-repo row with contradictory issue route on pr kind defers",
    ledger: lines(
      receipt(),
      entry("select", {
        ref: "https-github.com-o-r-issues-12",
        ref_identity: prId("o/r", "12"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "same-repo unverified select-receipt beside a review-round defers",
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: "#12",
        role: "implementer",
        ref_identity: unverifiedId("12", ""),
      }),
      round({ ref: cleanRef(ref) }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "same-repo pinned unverified select-receipt defers",
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: "#12",
        role: "implementer",
        pin: true,
        ref_identity: unverifiedId("12", ""),
      }),
    ),
    defers: true,
    refused: true,
    env: handedOff,
  },
  {
    name: "other-repo local PR-12 with external unverified under declared history defers",
    history: ["other"],
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        repo: "other",
        ref: "PR-12",
        ref_identity: { ...localId("PR-12", "other"), external: "unverified" },
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "other-repo legacy flattened URL naming this checkout path defers",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        repo: "other",
        ref: "https:-github.com-o-r-pull-12",
      }),
    ),
    defers: true,
    env: handedOff,
  },
  ...[
    "https:-github.com-o-r-pull-12-conflicts",
    "https:-github.com-o-r-pull-12-files-abc..def",
    "https:-github.com-o-r-pull-12-foo",
    "https:-github.com-o-other-pull-12-conflicts",
    "013",
  ].map((label): Case => ({
    name: `same-repo unverified select-receipt labelled ${label} defers`,
    ledger: lines(
      imp(),
      entry("select-receipt", {
        ref: label,
        role: "implementer",
        ref_identity: unverifiedId("12", ""),
      }),
    ),
    defers: true,
    env: handedOff,
  })),
  ...[
    ["github.com-o-r#12", "12-"],
    ["github.com-o-r#12-", "12-"],
    ["github.com/o/r#12-", "12-"],
    [`o/r/pull/12#12-${"a".repeat(49)}`, `12-${"a".repeat(49)}`],
    [`o/r/pull/12#12-${"a".repeat(50)}`, `12-${"a".repeat(50)}`],
  ].map(([label = "", item = ""]): Case => ({
    name: `${label.length}-character label ${label.slice(0, 24)} with item ${item.slice(0, 8)} defers`,
    ledger: lines(
      receipt(),
      entry("select-receipt", { ref: label, ref_identity: prId("o/r", item) }),
    ),
    defers: true,
    env: handedOff,
  })),
  ...[
    "o/r/pull/12#12-ab1c",
    "o/r/pulls/12#12-ab1c",
    "o/r/pull-requests/12#12-ab1c",
    "o/r/merge_requests/12#12-ab1c",
    "x/issues/12#12-ab1c",
    "github.com/o/r/pull/12/files#12-ab1c",
  ].map((label): Case => ({
    name: `suffixed PR select-receipt labelled ${label} defers`,
    ledger: lines(
      receipt(),
      entry("select-receipt", { ref: label, ref_identity: prId("o/r", "12-ab1c") }),
    ),
    defers: true,
    env: handedOff,
  })),
  ...[
    `github.com-o-r#12-${"b".repeat(60)}`.slice(0, 64),
    `o/r/pull/12#12-${"a".repeat(60)}`.slice(0, 64),
  ].map((label): Case => ({
    name: `64-character label that is not the written cut ${label.slice(0, 20)} defers`,
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        ref: label,
        ref_identity: prId("o/r", `12-${"a".repeat(60)}`),
      }),
    ),
    defers: true,
    env: handedOff,
  })),
  {
    name: "suffixed PR select-receipt under other repo defers",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        repo: "other",
        ref: "github.com-o-r#12-ab1c",
        ref_identity: prId("o/r", "12-ab1c"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "suffixed PR select-receipt with other repo_path defers",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        ref: "github.com-o-other#12-ab1c",
        ref_identity: prId("o/other", "12-ab1c"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "suffixed PR non-selection event defers",
    ledger: lines(
      receipt(),
      round({
        ref: "github.com-o-r#12-ab1c",
        ref_identity: prId("o/r", "12-ab1c"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  ...(
    [
      ["pin", true],
      ["pinned", true],
      ["disputed_authorship", true],
      ["author_conflict", true],
      ["cap_decision", "final-review"],
    ] as const
  ).map(([field, value]): Case => ({
    name: `suffixed PR select-receipt with control ${field} defers`,
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        ref: "github.com-o-r#12-ab1c",
        [field]: value,
        ref_identity: prId("o/r", "12-ab1c"),
      }),
    ),
    defers: true,
    env: handedOff,
  })),
  ...(
    [
      ["amendment_of", "deadbeef"],
      ["amends", "deadbeef"],
      ["parent_digest", "deadbeef"],
      ["parent_row_id", "deadbeef"],
      ["parent_conflict", true],
    ] as const
  ).map(([field, value]): Case => ({
    name: `suffixed PR select-receipt with parent link ${field} defers`,
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        ref: "github.com-o-r#12-ab1c",
        [field]: value,
        ref_identity: prId("o/r", "12-ab1c"),
      }),
    ),
    defers: true,
    env: handedOff,
  })),
  {
    name: "suffixed PR select-receipt with numeric item_id defers",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        ref: "github.com-o-r#012",
        ref_identity: prId("o/r", "012"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "suffixed PR select-receipt with item_id different from ref tail defers",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        ref: "github.com-o-r#12-ab1c",
        ref_identity: prId("o/r", "12-zzzz"),
      }),
    ),
    defers: true,
    env: handedOff,
  },
  {
    name: "suffixed PR select-receipt labelled with 68 characters is ignored as Python does",
    ledger: lines(
      receipt(),
      entry("select-receipt", {
        ref: `github.com-o-r#12-${"a".repeat(50)}`,
        ref_identity: prId("o/r", `12-${"a".repeat(50)}`),
      }),
    ),
    env: handedOff,
  },
  (() => {
    const longPath = `o/${"r".repeat(50)}`;
    const longRef = `github.com/${longPath}#12`;
    return {
      name: "suffixed PR select-receipt with subject ref of 64+ characters defers",
      remote: `https://github.com/${longPath}.git`,
      args: flags({ "--ref": longRef }),
      ledger: lines(
        receipt({ ref: cleanRef(longRef), ref_identity: prId(longPath, "12") }),
        entry("select-receipt", {
          ref: "github.com-o-r#12-ab1c",
          ref_identity: prId(longPath, "12-ab1c"),
        }),
      ),
      defers: true,
      env: handedOff,
    };
  })(),
];

const legacy = (over: Fields = {}): Fields =>
  entry("select", { ref: "#12", ref_identity: unverifiedId("12"), ...over });
const unverifiedSelects: Case[] = [
  ...["#12", "12", "pr-12", "r#12", "https:-github.com-o-r-pull-12-files"].map((label): Case => ({
    name: `unverified implementer select labelled ${label}`,
    ledger: lines(receipt(), legacy({ ref: label, role: "implementer" })),
    env: handedOff,
    oracleExitCode: 0,
  })),
  {
    name: "unverified pull URL select with an explicit PR claim",
    ledger: lines(
      receipt(),
      legacy({
        ref: "https:-github.com-o-r-pull-12",
        ref_identity: { ...unverifiedId("12", "github.com/o/r"), item_kind: "pr" },
      }),
    ),
    oracleExitCode: 0,
  },
  {
    name: "unverified select on a different label beside a mismatch",
    args: flags({ "--effort": "low", "--assets": "../home/assets.yaml" }),
    ledger: lines(receipt(), legacy({ ref: "o-r#12", ref_identity: unverifiedId("12", "o/r") })),
    oracleExitCode: 3,
  },
  {
    name: "unverified reviewer select under the host cap",
    ledger: lines(
      imp(),
      legacy({ ref: "r#12", ref_identity: unverifiedId("12", "r"), worker_run: "old" }),
      ...rounds(2),
    ),
    oracleExitCode: 0,
  },
  {
    name: "unverified select at the host cap under a wider policy",
    ledger: lines(receipt(), legacy(), ...rounds(3)),
    policy: 'Review-options: {"max_rounds": 5}',
    defers: true,
    refused: true,
  },
  ...[
    { ref: "#13" },
    { ref: "other#12" },
    { ref: "https:-github.com-other-r-pull-12" },
    { ref_identity: unverifiedId("13") },
    { repo: "other", ref_identity: unverifiedId("12", "r") },
    { ref_identity: unverifiedId("12", "other") },
    { ref_identity: { ...unverifiedId("12"), item_kind: "issue" } },
    { ref_identity: { ...unverifiedId("12"), claim: undefined } },
    { ref_identity: { ...unverifiedId("12"), version: true } },
    { ref_identity: { ...unverifiedId("12"), extra: true } },
    { parent_digest: "a".repeat(64) },
    { ref_shadow: {} },
    { run_id: "sel-1", worker_run: "other" },
    { base: "a".repeat(40) },
  ].map((over): Case => ({
    name: `unverified select defers for ${JSON.stringify(over)}`,
    ledger: lines(receipt(), legacy(over)),
    defers: true,
  })),
  ...["pin", "pinned", "disputed_authorship", "author_conflict", "cap_decision"].map(
    (field): Case => ({
      name: `unverified select carrying ${field}`,
      ledger: lines(receipt(), legacy({ [field]: "hold" })),
      defers: true,
      refused: true,
    }),
  ),
];

await runCases([...deferGuards, ...unverifiedSelects]);
