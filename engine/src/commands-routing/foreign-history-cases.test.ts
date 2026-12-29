import type { Case } from "./reviewer-other-cases.test.ts";

const pr = "github.com/acme/orchard#42";
const path = "acme/grove";
const fetch = "github.com/" + path;
const mark = [{ reader: "cap", current: "distinct", shadow: "unresolved" }];
const identity = {
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: path,
  item_id: "42",
  proof: { fetch },
};
const args = (ref: string) => ["--role", "reviewer", "--ref", ref, "--run-id", "auto"];
const round = (i: number) => ({
  repo: "grove",
  event: "review-round",
  ref: fetch + "#42",
  ref_identity: identity,
  ts: "2026-03-01T1" + String(i) + ":00:00+00:00",
  round: i + 1,
  run_id: "foreign-" + String(i),
  result: i === 0 ? "clean" : "findings",
});
const cap = { event: "review-cap", repo: "grove", ref: "PR-42", decision: "final-review" };
const unverified = {
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "42",
  claim: "",
};
const receipt = { repo: "orchard", event: "select-receipt", ref: "42", ref_identity: unverified };
const own = (i: number) => ({
  ...round(i),
  repo: "orchard",
  ref: i === 0 ? pr : "github.com-acme-orchard#42",
  run_id: "local-" + String(i),
  ref_identity: {
    ...identity,
    repo_path: "acme/orchard",
    proof: { fetch: "github.com/acme/orchard" },
  },
  ref_shadow: mark,
});
const legacy = ["#42", "PR-42", "grove#42", "42"].map((ref, i) => ({
  ...round(i),
  ref,
  ref_identity: undefined,
}));
const mixed = [...legacy, cap, { ...cap, ref: "grove#42", decision: "ask" }];
const ownCap = { ...cap, repo: "orchard", ref: pr, ref_identity: own(0).ref_identity };
const datedCap = { ...cap, ts: "2026-03-06T10:00:03+00:00", ref: "#42" };
const bare = args("42");
const verified = args(pr);
const foreign = round(0);

const legacyWork = [
  "select",
  "select-receipt",
  "select-floor",
  "dispatch-check",
  "dispatch",
  "dispatch-hold",
  "dispatch-exempt",
  "friction",
  "escalate",
  "failure",
  "complete",
  "implementation",
  "self-review",
  "merge-review-chain",
  "revert",
  "scope",
  "plan",
  "board-nudge",
  "stalled-tick",
  "filing",
  "report",
  "retro",
  "retro-upstream",
  "handback-receipt",
].map((event, i) => ({ event, repo: "grove", ref: ["PR-42", "grove#42", "#42", "42"][i % 4] }));
const implementation = { event: "implementation", repo: "grove", ref: "PR-42" };

export const foreignAnswers: Case[] = [
  ...["select", "complete", "friction"].flatMap((event) => [
    {
      name: "slice 2: bare number with foreign legacy " + event,
      args: bare,
      rows: [{ event, repo: "grove", ref: "#42" }],
    },
    {
      name: "slice 2: verified PR with foreign unverified " + event,
      args: verified,
      rows: [own(0), { event, repo: "grove", ref: "PR-42", ref_identity: unverified }],
    },
    {
      name: "slice 2: verified PR with foreign flattened " + event,
      args: verified,
      rows: [own(0), { event, repo: "grove", ref: "github.com-acme-grove#42" }],
    },
  ]),
  {
    name: "slice 2: bare number with foreign legacy work and a foreign round",
    args: bare,
    rows: [foreign, { event: "complete", repo: "grove", ref: "#42" }],
    expected: "advisory: 42 (cap) current=distinct shadow=unresolved",
  },
  ...["reviewer", "implementer"].flatMap((role) =>
    [false, true].map((withCap) => ({
      name: role + " with legacy work and " + (withCap ? "one cap advisory" : "no advisory"),
      args: ["--role", role, "--ref", pr, "--repo-dir", ".", "--run-id", "auto"],
      ...(role === "implementer" ? { without: "--implementer" } : {}),
      rows: [
        own(0),
        { ...own(1), event: "select-receipt" },
        ...legacyWork,
        ...["reviewer", "orchestrator", "unknown"].flatMap((historyRole) =>
          legacyWork.map((row) => ({ ...row, role: historyRole })),
        ),
        ...(withCap ? mixed : []),
      ],
    })),
  ),
  ...["42", "#42", "PR-42"].flatMap((ref) =>
    [1, 3].map((n) => ({
      name: "foreign rounds " + String(n) + " with " + ref,
      args: args(ref),
      rows: [
        n === 1
          ? receipt
          : { ...receipt, ref_identity: { ...unverified, item_kind: "pr" }, ref_shadow: mark },
        ...[0, 1, 2].slice(0, n).map(round),
      ],
    })),
  ),
  {
    name: "foreign picks alone",
    args: bare,
    rows: ["select", "implementation", "complete", "escalate"].map((event) => ({
      ...foreign,
      event,
    })),
  },
  { name: "no checkout remotes", args: bare, remotePath: "", rows: [foreign] },
  {
    name: "foreign fetch decision and round",
    args: bare,
    rows: [foreign, { ...cap, ref: foreign.ref, ref_identity: identity }],
  },
  {
    name: "marked local history beside foreign decisions",
    args: verified,
    rows: [own(0), { ...own(1), event: "select-receipt" }, ...mixed],
  },
  {
    name: "reviewer rounds still give a cap advisory",
    args: verified,
    rows: [{ ...legacy[0], role: "reviewer" }],
  },
  ...["implementer", "unrecognized", null].map((role) => ({
    name: "foreign decision with effective implementer role " + String(role),
    args: verified,
    rows: [{ ...datedCap, role }],
  })),
  {
    name: "foreign decision alone",
    args: verified,
    rows: [{ ...cap, decision: "close-and-redesign" }],
  },
  {
    name: "marked local rounds still reach cap",
    args: verified,
    policy: '- Review-options: {"max_rounds": 2}\n',
    rows: [own(0), own(1), ...mixed],
  },
  { name: "local decision still holds", args: verified, rows: [ownCap, ...mixed] },
];

/** Python admits a round by the row's repository name, through its aliases. The path its proof names
 * changes nothing, so these rounds are the bare number's own: they mark the row, then hold. */
export function namedRepoAnswers(assets: string): Case[] {
  const aliases = "preferences:\n  ledger:\n    repo_aliases:\n      grove: orchard\n";
  const advisory = "advisory: 42 (cap) current=distinct shadow=unresolved";
  const inspect = "action: hold review; inspect identity with orch.py correct-identity";
  return [
    { label: "same repo orchard", repo: "orchard", more: {} },
    { label: "aliased foreign repo", repo: "grove", more: { assets: assets + aliases } },
  ].flatMap(({ label, repo, more }) => {
    const rows = [0, 1, 2].map((i) => ({ ...round(i), repo }));
    const decided = { ...cap, repo, ref: foreign.ref, ref_identity: identity };
    return [
      { name: label, rows: rows.slice(0, 1), expected: advisory },
      { name: label + " at the limit", rows, expected: inspect },
      { name: label + " with a decision", rows: [decided], expected: inspect },
    ].map((spec) => ({ ...spec, ...more, args: bare }));
  });
}

type Deferred = Case & { reason: string };
const reason = "other rows name the pull request";
export function foreignDefers(assets: string): Deferred[] {
  const decision = (name: string, patch: Record<string, unknown>): Deferred => ({
    name,
    args: verified,
    rows: [{ ...cap, ...patch }],
    reason,
  });
  const proof = (name: string, patch: Record<string, unknown>): Deferred => ({
    name,
    args: bare,
    rows: [{ ...foreign, ...patch }],
    reason,
  });
  return [
    ...["parent_digest", "pin", "linked_issues"].map((field) => ({
      name: "slice 2: bare number with foreign legacy work carrying " + field,
      args: bare,
      rows: [{ event: "select", repo: "grove", ref: "#42", [field]: ["x"] }],
      reason: "another repository's row has an advisory of its own",
    })),
    ...["reviewer", "orchestrator", "unknown"].flatMap((role) => [
      {
        ...decision("legacy cap filtered by role " + role, { ...datedCap, role }),
        oracle: "unmarked" as const,
      },
      {
        ...proof("fetch cap filtered by role " + role, { ...datedCap, ref: foreign.ref, role }),
        oracle: "unmarked" as const,
      },
    ]),
    {
      name: "legacy implementation on local commit",
      args: verified,
      rows: [{ ...implementation, head: "$HEAD" }],
      moved: true,
      oracle: "hold",
      reason,
    },
    {
      name: "legacy implementation by historical name",
      args: verified,
      rows: [implementation],
      historicalName: "grove",
      reason,
    },
    {
      name: "legacy implementation by alias",
      args: verified,
      rows: [implementation],
      assets: assets + "preferences:\n  ledger:\n    repo_aliases:\n      grove: orchard\n",
      reason,
    },
    ...["parent_digest", "amends", "pin", "linked_issues"].map((field) => ({
      name: "legacy work with " + field,
      args: verified,
      rows: [{ ...implementation, [field]: ["x"] }],
      reason,
    })),
    ...["identity-correction", "capacity-success", "future-event"].map((event) => ({
      name: "legacy event outside list " + event,
      args: verified,
      rows: [{ ...implementation, event }],
      reason,
    })),
    {
      name: "unknown archived legacy event",
      args: verified,
      damaged: {
        archive: true,
        line: JSON.stringify({ ...implementation, event: "future-event" }),
      },
      reason,
    },
    { ...proof("declared repo", {}), historicalName: "grove" },
    { ...proof("same remote", {}), remotePath: path },
    { ...proof("unparsed remote", {}), remotePath: "not a repository" },
    ...["base", "head", "old_base", "old_head", "delta_from", "candidate_parent"].map((field) => ({
      ...proof("reachable " + field, { [field]: "$HEAD" }),
      moved: true,
    })),
    proof("same repo ORCHARD", { repo: "ORCHARD" }),
    ...["orchard", "ORCHARD"].map((repo) => decision("same legacy " + repo, { repo })),
    {
      name: "own bare round",
      args: bare,
      rows: [{ ...receipt, event: "review-round" }],
      reason: "an unverified number's own rounds print an advisory",
    },
    ...["#042", "#42-abc", "orchard#42"].map((ref) => decision("ambiguous legacy " + ref, { ref })),
    ...["amends", "parent_digest", "pin", "cap_decision"].map((key) =>
      decision("legacy " + key, { [key]: "x" }),
    ),
    {
      name: "correction beside foreign decision",
      args: verified,
      rows: [cap, { event: "identity-correction" }],
      reason: "identity corrections need Python",
    },
    {
      name: "transfers beside foreign decision",
      args: verified,
      rows: [cap],
      assets: assets + "preferences:\n  review:\n    repo_transfers:\n      grove: orchard\n",
      reason: "the assets file needs the full check",
    },
    ...[
      { proof: { adapter: "github", target: foreign.ref } },
      { kind: "issue" },
      { proof: { fetch, route: "issues" } },
    ].map((patch, i) =>
      proof("ambiguous proof " + String(i), { ref_identity: { ...identity, ...patch } }),
    ),
    proof("inconsistent ref", { ref: "github.com/acme/else#42" }),
    proof("cut ref", { ref: "a".repeat(61) + "#42" }),
    ...["ref_shadow", "amends", "parent_digest"].map((key) =>
      decision("own decision " + key, { ...ownCap, [key]: key === "ref_shadow" ? mark : "x" }),
    ),
  ];
}
