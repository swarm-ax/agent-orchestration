import { assets, compare, plain, pool } from "./select-sandbox.process.test.ts";

const offers = [
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--complexity",
  "standard",
  "--risk",
  "low",
];
const surface = [...offers, "--surface-rule", "stacked"];
const ui = [...offers, "--ui", "--prefer-family"];
const plan = [...offers, "--plan", "garden", "--role", "implementer", "--ref", "seed"];
const garden = [
  "# Garden",
  "",
  "## Current state",
  "",
  "### Items",
  "",
  "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| seed | Seed | pending | | no | | | | |",
  "",
].join("\n");
const file = "plans/garden.md";
const future = "2099-01-01T00:00:00+00:00";
const host = assets(
  pool("claude", "manual_reset: true"),
  pool(
    "codex",
    "policy: spend-first",
    "windows:",
    "  - window: 7d",
    "    used_percent: 12",
    "    resets_at: " + future,
  ),
  "followups:",
  "  - kind: resume",
  "    ref: waiting",
  "    needs: T3",
  "    after: " + future,
);
await compare(
  [
    {
      name: "stacked surface with manual reset, probe window and future follow-up",
      args: surface,
      assets: host,
    },
    { name: "UI preferred family matches", args: [...ui, "anthropic"], assets: plain },
    { name: "UI preference unavailable", args: [...ui, "missing"], assets: host },
    {
      name: "another ready item",
      args: plan,
      assets: plain,
      git: true,
      files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: garden\n" },
      home: { [file]: garden + "| water | Water | pending | | no | | | | |\n" },
    },
    {
      name: "stable plan item without a run",
      args: plan,
      assets: plain,
      git: true,
      files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: garden\n" },
      home: { [file]: garden },
    },
  ],
  [
    {
      name: "another surface",
      args: [...offers, "--surface-rule", "other"],
      assets: plain,
      reason: "surface rule needs Python",
    },
    {
      name: "family outside UI",
      args: [...offers, "--prefer-family", "openai"],
      assets: plain,
      reason: "UI family preference",
    },
    {
      name: "surface with a receipt",
      args: [...surface, "--run-id", "auto"],
      assets: plain,
      reason: "tracked or phased selection",
    },
    {
      name: "a follow-up could print",
      args: surface,
      assets: host.replace("    after:", "    on_recovery: true\n    after:"),
      reason: "a follow-up may be due",
    },
    {
      name: "a paused stable item",
      args: plan,
      assets: plain,
      git: true,
      files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: garden\n" },
      home: { [file]: garden + '\n<!-- orch:paused {"item seed": "waiting"} -->\n' },
      reason: "plan item paused",
    },
    {
      name: "an empty gate index must be removed by Python",
      args: plan,
      assets: plain,
      git: true,
      files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: garden\n" },
      home: { [file]: garden, "ledger.jsonl": "", "ledger.jsonl.gates.json": "{}" },
      reason: "empty gate index would be removed",
    },
  ],
);
