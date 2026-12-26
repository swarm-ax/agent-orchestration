const args = [
  "--role",
  "implementer",
  "--ref",
  "github.com/acme/orchard#7",
  "--repo-dir",
  ".",
  "--run-id",
  "auto",
];
const ts = new Date(Date.now() - 60000).toISOString();
const history = Array.from({ length: 5 }, (_, i) => {
  const common = {
    repo: "orchard",
    ref: "seed-" + String(i),
    ts,
    role: "implementer",
    complexity: "standard",
    risk: "low",
    run_id: "old-" + String(i),
  };
  return [
    { ...common, event: "select", provider: "codex", model: "gpt-6-2-sol", effort: "low" },
    { ...common, event: "review-round", run_id: "review-" + String(i) },
    { ...common, event: "complete", outcome: "ok" },
  ];
}).flat();

export function trackedCases(assets: string): {
  name: string;
  args: string[];
  without: string;
  assets?: string;
  rows?: Record<string, unknown>[];
  plan?: string;
}[] {
  const root = "github.com/acme/orchard";
  const identity = {
    version: 1,
    kind: "pr",
    authority: "github.com",
    repo_path: "acme/orchard",
    item_id: "7",
    proof: { fetch: root },
  };
  const receipt = { repo: "orchard", event: "select-receipt" };
  const base = { without: "--implementer", args };
  return [
    { ...base, name: "tracked implementer receipt" },
    ...["low", "medium"].map((risk) => ({
      ...base,
      name: "grant preview at " + risk + " risk",
      args: [...previewArgs, "--risk", risk],
      assets: previewAssets("status: exhausted"),
    })),
    {
      ...base,
      name: "tracked implementer with separate tasks and issue",
      rows: [
        {
          ...receipt,
          ref: "#7-task",
          ref_identity: {
            version: 1,
            kind: "unverified",
            item_kind: "unknown",
            item_id: "",
            claim: "",
          },
        },
        { ...receipt, ref: root + "#7-task", ref_identity: { ...identity, item_id: "7-task" } },
        {
          ...receipt,
          ref: "https:-github.com-acme-orchard-issues-7",
          ref_identity: { ...identity, kind: "issue", proof: { fetch: root, route: "issues" } },
        },
      ],
    },
    { ...base, name: "tracked implementer with measured history", rows: history },
    {
      ...base,
      name: "tracked implementer with rework and escalation",
      rows: history.flatMap((row) =>
        row.event === "complete"
          ? [
              { ...row, event: "escalate", from: "codex:gpt-6-2-sol@low" },
              { ...row, outcome: "rework", effective: "codex:gpt-6-2-sol@low" },
            ]
          : [row],
      ),
    },
    {
      ...base,
      name: "tracked implementer with conditional grant",
      args: [...args, "--available", "claude:claude-fable-5-2,codex:gpt-6-2-sol"],
      assets:
        assets +
        "preferences:\n  approved_emergency:\n    - {target: claude-fable-5-2, when: {risk: [high]}}\n",
    },
    {
      ...base,
      name: "tracked implementer with missing provider",
      args: [...args, "--available", "unknown:no-model,codex:gpt-6-2-sol"],
    },
    {
      ...base,
      name: "tracked implementer with a closed pool",
      assets: assets.replace("status: ok", "status: exhausted"),
    },
    {
      ...base,
      name: "tracked implementer with a follow-up",
      assets:
        assets +
        "preferences:\n  approved_emergency: [claude-fable-5-2]\nfollowups:\n  - kind: resume\n    ref: garden\n    needs: T2\n    recorded_at: '" +
        ts +
        "'\n",
    },
    {
      ...base,
      name: "tracked implementer with paused PR follow-ups across ref spellings",
      plan:
        "# P\n\n## Current state\n" +
        '<!-- orch:paused {"ref acme/orchard#99": "owner hold"} -->\n' +
        "| ID | Item | PR/issue | State | Needs owner | Note | After | Updated |\n" +
        "| --- | --- | --- | --- | --- | --- | --- | --- |\n" +
        "| A | other | #42 | pending | no | | | |\n",
      assets:
        assets +
        "followups:\n" +
        "  - kind: resume\n    ref: '#99'\n    needs: T2\n    recorded_at: '" +
        ts +
        "'\n" +
        "  - kind: resume\n    ref: acme/orchard#99\n    needs: T2\n    recorded_at: '" +
        ts +
        "'\n" +
        "  - kind: resume\n    ref: https://github.com/acme/orchard/pull/99\n    needs: T2\n    recorded_at: '" +
        ts +
        "'\n" +
        "  - kind: resume\n    ref: garden\n    needs: T2\n    recorded_at: '" +
        ts +
        "'\n",
    },
    {
      ...base,
      name: "tracked implementer with thread-paused follow-up",
      plan:
        "# P\n\n## Current state\n" +
        '<!-- orch:paused {"item A": "owner hold"} -->\n' +
        "| ID | Item | PR/issue | State | Needs owner | Note | After | Updated | Threads |\n" +
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n" +
        "| A | work | #99 | in progress | no | | | | thread-paused |\n" +
        "| B | other | #42 | in progress | no | | | | thread-live |\n",
      assets:
        assets +
        "followups:\n" +
        "  - kind: resume\n    ref: garden\n    thread: thread-paused\n    needs: T2\n    recorded_at: '" +
        ts +
        "'\n" +
        "  - kind: resume\n    ref: meadow\n    thread: thread-live\n    needs: T2\n    recorded_at: '" +
        ts +
        "'\n",
    },
    {
      ...base,
      name: "tracked implementer with aliased provider follow-up need",
      assets:
        assets.replace(
          "  - id: codex\n    status: ok\n",
          "  - id: codex\n    status: ok\n    aliases: [cx]\n",
        ) +
        "followups:\n  - kind: resume\n    ref: garden\n    needs: provider:cx/T2\n    recorded_at: '" +
        ts +
        "'\n",
    },
    {
      ...base,
      name: "tracked implementer with uppercase emergency wildcard for follow-up",
      assets:
        assets +
        'preferences:\n  approved_emergency: ["CODEX:*"]\nfollowups:\n  - kind: resume\n    ref: garden\n    needs: provider:codex/T4\n    recorded_at: \'' +
        ts +
        "'\n",
    },
    { ...base, name: "tracked implementer at high risk", args: [...args, "--risk", "high"] },
  ];
}

const group = "groups:\n      - name: premium\n        models: [claude-fable-5-2]\n        ";
const previewArgs = [...args, "--available", "google:gemini-4-hydrogen,claude:claude-fable-5-2"];
const previewAssets = (setting: string) =>
  [
    "version: 1",
    "providers:",
    "  - {id: google, status: ok}",
    "  - id: claude",
    "    " + setting,
    "preferences:",
    "  approved_emergency: [{target: claude-fable-5-2, when: {complexity: [frontier]}}]",
    "",
  ].join("\n");

export const grantPreviews = Object.entries({
  provider: "status: exhausted",
  group: group + "status: exhausted",
  model: group + "exhausted_models: {claude-fable-5-2: '2099-01-01T00:00:00+00:00'}",
  avoid: "policy: avoid",
  metered: "pay_per_use: true",
}).map(([name, setting]) => ({
  name: "grant preview for " + name,
  without: "--implementer",
  args: [...previewArgs, "--risk", "high"],
  assets: previewAssets(setting),
  oracle: "grant" as const,
  reason:
    name === "metered"
      ? "the assets file needs the full check"
      : "reviewer preview may add grant notes",
}));
