import { planAnswers, planDefers } from "./plan-item-cases.test.ts";
import type { Case } from "./reviewer-other-cases.test.ts";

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

const tracked = ["--role", "implementer", "--repo", "orchard", "--ref"];
const local = [...tracked, "cut-a"];
const checkout = ["--repo-dir", "."];
const explicit = ["--run-id", "work-7"];

export function trackedCases(assets: string): Case[] {
  const base = { without: "--implementer", args };
  return [
    { ...base, name: "tracked implementer receipt" },
    ...planAnswers,
    ...(
      [
        ["alias", "fast:gpt-6-2-sol"],
        ["case-folded pool", "CODEX:gpt-6-2-sol"],
        ["two routes sharing a pool", "fast:gpt-6-2-sol,backup:gpt-6-2-sol"],
        ["unconfigured provider", "outside:gpt-6-2-sol"],
      ] as const
    ).map(([name, pairs]) => ({
      ...base,
      name: "tracked calibration " + name,
      assets: assets + "    aliases: [fast, backup]\n",
      args: [...args, "--available", pairs],
      expected: "dispatch " + pairs.split(":")[0] + "/",
      rows: history,
    })),
    {
      ...base,
      name: "tracked handback outranks quota surplus in the receipt",
      expected: "note: demoted codex:gpt-6-2-sol@low",
      assets:
        assets +
        `    windows: [{window: 5h, used_percent: 12, resets_at: ${new Date(Date.now() + 1500000).toISOString()}, observed_at: ${ts}}]\n` +
        "preferences: {quota: {pacing: on}, select: {early_handback_limit: 1}}\n",
      rows: [{ ...history[2], outcome: "incomplete", effective: "codex:gpt-6-2-sol@low" }],
    },
    {
      ...base,
      name: "tracked recent handback without effective",
      rows: [{ ...history[2], outcome: "incomplete" }],
    },
    ...[2, 3].map((count) => ({
      ...base,
      name: "tracked handback receipt " + count,
      expected: "note: demoted codex:gpt-6-2-sol@low",
      rows: Array.from({ length: count }, (_, n) => ({
        ...history[2],
        run_id: "early-" + n,
        outcome: "incomplete",
        effective: "codex:gpt-6-2-sol@low",
      })),
    })),
    {
      ...base,
      name: "repository implementer infers T3 from capabilities",
      args: [...local, "--available", "@./caps.json"],
      home: {
        "../work/caps.json": JSON.stringify({
          providers: [
            {
              providerInstanceId: "claude",
              canRunChildTask: true,
              models: [{ id: "claude-opus-5-5" }],
            },
            { providerInstanceId: "codex", canRunChildTask: true, models: [{ id: "gpt-6-2-sol" }] },
          ],
        }),
      },
      rows: Array.from({ length: 12 }, (_, i) => ({
        event: "dispatch-check",
        ts: new Date(Date.now() - (i + 1) * 60000).toISOString(),
        harness: "t3",
        provider_instance: "codex",
        result: "mismatch",
        verified: false,
        mismatches: ["effort"],
      })),
      expected: "t3/codex effort quarantined",
    },
    ...["codex", "claude", "codex,claude"].map((provider) => ({
      ...base,
      name: "tracked implementer excluding " + provider,
      args: [...args, "--exclude-provider", provider],
    })),
    ...[[], checkout].flatMap((dir) =>
      [[], explicit, ["--run-id", "auto"]].map((run) => ({
        ...base,
        name: "repository implementer " + (dir[1] ?? "cwd") + " " + (run[1] ?? "unbound"),
        args: [...local, ...dir, ...run],
      })),
    ),
    { ...base, name: "repository implementer shorthand", args: [...tracked, "#7", ...explicit] },
    {
      ...base,
      name: "repository implementer qualified",
      args: [...tracked, root + "#7", ...checkout],
    },
    {
      ...base,
      name: "repository implementer implicit repo",
      args: ["--role", "implementer", "--ref", "cut-a", ...explicit],
    },
    {
      ...base,
      name: "repository implementer file offers",
      args: [...local, ...explicit, "--available", "@./offers"],
      home: { "../work/offers": "codex:gpt-6-2-sol" },
    },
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

const resetAvoid = previewAssets("manual_reset: true\n    policy: avoid");
const highPreview = { without: "--implementer", args: [...previewArgs, "--risk", "high"] };
const skipped = "note: grant for claude-fable-5-2 skipped:";
export const grantPreviews: Case[] = [
  ...Object.entries({
    provider: "status: exhausted",
    group: group + "status: exhausted",
    model: group + "exhausted_models: {claude-fable-5-2: '2099-01-01T00:00:00+00:00'}",
    avoid: "policy: avoid",
  }).map(([name, setting]) => ({
    ...highPreview,
    name: "grant preview for " + name,
    assets: previewAssets(setting),
    expected: skipped,
  })),
  {
    ...highPreview,
    name: "tracked reset before avoid at high",
    assets: resetAvoid,
    expected: skipped,
  },
  {
    ...highPreview,
    name: "grant preview with a reviewer at the floor",
    assets: previewAssets("status: exhausted") + "  tier_floors: {T4: 54}\n",
  },
  {
    ...highPreview,
    name: "grant preview after the available model's note",
    assets: previewAssets("status: exhausted").replace(
      "approved_emergency: [",
      "approved_emergency: [{target: gemini-4-hydrogen, when: {risk: [low]}}, ",
    ),
    expected: skipped,
  },
];
export function trackedNotes(
  assets: string,
  stale: string,
  rounds: Record<string, unknown>[],
): Case[] {
  const base = { without: "--implementer", args };
  const ordered =
    assets.replace("id: codex", "id: codex\n    manual_reset: true") +
    "preferences:\n  approved_emergency:\n" +
    "    - {target: claude-opus-5-5, when: {complexity: [hard]}}\n" +
    "    - {target: gpt-6-2-sol, when: {complexity: [hard]}}\n";
  return [
    {
      ...base,
      name: "tracked due reads a skipped grant after quota filtering",
      assets:
        ordered.replace("manual_reset: true", "policy: avoid") +
        "followups:\n  - {kind: resume, ref: garden, needs: T2, recorded_at: '" +
        ts +
        "'}\n",
    },
    { ...base, name: "tracked cap before ranking", expected: "review-round --cap", rows: rounds },
    { ...base, name: "tracked stale reminder after grants", assets: ordered + stale },
    ...["low", "medium", "high"].map((risk) => ({
      ...base,
      name: "tracked reset before normal offers at " + risk,
      expected: "note: grant for gpt-6-2-sol skipped:",
      assets: ordered,
      args: [...args, "--risk", risk],
    })),
    ...["low", "medium"].map((risk) => ({
      ...base,
      name: "tracked reset before avoid at " + risk,
      expected: "note: grant for claude-fable-5-2 skipped:",
      assets: resetAvoid,
      args: [...previewArgs, "--risk", risk],
    })),
  ];
}

export function trackedDefers(assets: string, paused: string): (Case & { reason: string })[] {
  const base = { without: "--implementer", args };
  return [
    ...[
      [root + "/pull/7#7-task", "7-task"],
      [root + "#7---", "7---"],
      [root + "#7" + "-".repeat(55), "7" + "-".repeat(55)],
    ].map(([ref, item_id]) => ({
      ...base,
      name: "tracked ambiguous task " + ref,
      rows: [{ ...receipt, ref, ref_identity: { ...identity, item_id } }],
      reason: "other rows name the pull request",
    })),
    {
      ...base,
      name: "grant preview for metered",
      assets: previewAssets("pay_per_use: true"),
      args: highPreview.args,
      oracle: "grant" as const,
      reason: "the assets file needs the full check",
    },
    {
      ...highPreview,
      name: "grant preview below the implementer floor",
      assets: previewAssets("status: exhausted") + "  tier_floors: {T4: 49}\n",
      reason: "reviewer preview below the implementer floor",
    },
    ...[
      { name: "bad run", args: [...local, "--run-id", "bad id"], reason: "the run ID is refused" },
      {
        name: "used run",
        args: [...local, ...explicit],
        rows: [{ ...receipt, ref: "other", run_id: "work-7" }],
        reason: "the run ID is refused",
      },
      { name: "odd ref", args: [...tracked, "007"], reason: "a ref Python reads another way" },
      { name: "rubric", args: [...local, "--rubric", "invalid"], reason: "the rubric is refused" },
      {
        name: "empty checkout",
        args: [...local, "--repo-dir", ""],
        reason: "an empty path needs Python",
      },
    ].map((spec) => ({ ...base, ...spec, name: "repository implementer " + spec.name })),
    {
      ...base,
      name: "repository implementer unbound with a different time zone",
      args: local,
      env: { TZ: process.env.TZ === "Etc/GMT+7" ? "UTC" : "Etc/GMT+7" },
      reason: "the time zone needs Python",
    },
    { ...base, name: "tracked pause", plan: paused, reason: "a plan may pause this ref" },
    ...planDefers,
    {
      ...base,
      name: "tracked malformed discovery",
      args: [...args, "--available", "bad"],
      reason: "--ref needs Python",
    },
    {
      ...base,
      name: "tracked capacity",
      assets: assets + "    max_concurrent: 1\n",
      reason: "instance caps",
    },
    {
      ...base,
      name: "tracked preference",
      assets: assets + "preferences:\n  implementer_family: other\n",
      reason: "the assets file needs the full check",
    },
    {
      ...base,
      name: "tracked exhausted",
      assets: assets.replaceAll("status: ok", "status: exhausted"),
      reason: "no offer meets the tier",
    },
    {
      ...base,
      name: "tracked pending",
      assets:
        assets + "preferences:\n  approved_emergency: [{target: gpt-6-2-sol, until: reset}]\n",
      reason: "a pending grant",
    },
    {
      ...base,
      name: "tracked surface",
      args: [...args, "--surface-rule", "stacked"],
      reason: "tracked or phased selection",
    },
    ...[
      ["--phase", "plan"],
      ["--coordination", "1"],
    ].map((flags) => ({
      ...base,
      name: "tracked " + flags[0],
      args: [...args, ...flags],
      reason: "--ref needs Python",
    })),
    {
      ...base,
      name: "tracked owner answer",
      expected: "owner answer:",
      plan: 'Repo: acme/orchard\n## Current state\n| ID | State | Ref | Needs owner | Decisions |\n| A | pending | github.com/acme/orchard#7 | yes: Ship? | [{"at":"2026-01-01T12:00:00Z","question":"Ship?","text":"yes","source":"peer"}] |\n',
      reason: "an owner decision may be open for this ref",
    },
    ...[["--full"], ["--override", "codex:gpt-6-2-sol"]].map((flags) => ({
      ...base,
      name: "tracked " + flags[0],
      args: [...args, ...flags],
      reason: "flag needs argparse",
    })),
  ];
}
