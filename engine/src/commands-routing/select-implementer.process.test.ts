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
      name: "dispatch spelling differs from the calibration pool",
      args: surface,
      assets: assets(pool("Claude"), pool("codex")),
    },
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
      args: [...offers, "--surface-rule", "hours"],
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
      name: "a stable item sharing a ref with a paused item",
      args: plan,
      assets: plain,
      git: true,
      files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: garden\n" },
      home: {
        [file]:
          garden +
          '| water | Water | pending | seed | no | | | | |\n\n<!-- orch:paused {"item water": "waiting"} -->\n',
      },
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

const at = (minutes: number) =>
  new Date(Date.now() + minutes * 60000).toISOString().slice(0, 19) + "+00:00";
const local = {
  args: plan,
  assets: plain,
  git: true,
  files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: garden\n" },
};
const asked = garden.replace("pending | | no", "pending | | yes: Pick color?");
const recorded = asked
  .replace("Updated |", "Updated | Decisions |")
  .replace("--- |\n| seed", "--- | --- |\n| seed")
  .replace(
    "color? | | | | |",
    'color? | | | | | [{"at":"2026-01-01","question":"Pick color?","text":"blue"}] |',
  );
const other =
  garden +
  '| other | Other | in-progress | | no | t-1 | | | |\n\n<!-- orch:paused {"item other":"waiting"} -->\n';
const shared = { ts: at(-120), ref: "item-1", repo: "garden", run_id: "r1" };
const selected = { ...shared, role: "implementer", effective: "codex:gpt-6-2-sol@low" };
const history =
  [
    {
      ...selected,
      event: "select",
      repo: "old-garden",
      complexity: "standard",
      risk: "low",
      provider: "codex",
      model: "gpt-6-2-sol",
      effort: "low",
    },
    {
      ...shared,
      event: "review-round",
      run_id: "rev-1",
      result: "findings",
      finding_classes: { security: 1 },
    },
    { ...selected, event: "complete", outcome: "ok" },
  ]
    .map((row) => JSON.stringify(row))
    .join("\n") + "\n";
await compare(
  [
    {
      ...local,
      name: "stable ID with an unanswered question and no Ref",
      home: { [file]: asked },
    },
    {
      ...local,
      name: "a decision in another plan with the same ID",
      home: { [file]: garden, "plans/q.md": recorded },
    },
    {
      name: "invalid surface before a valid repetition",
      args: ["--surface-rule", "zzz", ...surface],
      assets: plain,
    },
    {
      name: "invalid surface before missing offers",
      args: ["--surface-rule", "zzz"],
      assets: plain,
    },
    {
      name: "preference note precedes spare quota",
      args: [...ui, "missing"],
      assets: assets(
        pool("claude"),
        pool(
          "codex",
          "windows:",
          "  - window: 7d",
          "    used_percent: 5",
          "    resets_at: " + at(600),
          "    observed_at: " + at(-5),
        ),
      ),
    },
    {
      name: "calibration joins historical repository aliases",
      args: surface,
      assets: plain + 'preferences:\n  ledger:\n    repo_aliases: {"old-garden": "garden"}\n',
      home: { "ledger.jsonl": history },
      env: { AO_LEDGER_CACHE: "0" },
    },
  ],
  [
    {
      ...local,
      name: "stable ID with its own answer and no Ref",
      home: { [file]: recorded },
      reason: "an owner decision may be open for this ref",
      python: "owner answer: blue",
    },
    {
      ...local,
      name: "external plan with a thread pause",
      args: plan.map((arg) => (arg === "garden" ? "custom.md" : arg)),
      files: { ...local.files, "custom.md": other, "custom.threads.json": "{" },
      reason: "plan outside the scanned folder",
    },
    {
      name: "surface hint before a valid repetition",
      args: ["--surface-rule", "bogus", ...surface],
      assets: plain,
      reason: "invalid choice",
    },
    {
      ...local,
      name: "duplicate plan item",
      home: { [file]: garden + "| seed | Again | pending | | no | | | | |\n" },
      reason: "open plan and stable item ID required",
    },
    {
      ...local,
      name: "another paused item can name this ref through a thread",
      home: {
        [file]: other,
        "plans/garden.threads.json": JSON.stringify({
          repo: "garden",
          threads: [{ id: "t-1", ref: "seed", state: "running", role: "implementer" }],
        }),
      },
      reason: "a plan may pause this ref",
    },
    {
      ...local,
      name: "external owner decision",
      args: plan.map((arg) => (arg === "garden" ? "custom.md" : arg)),
      files: {
        ...local.files,
        "custom.md": garden
          .replace("Updated |", "Updated | Decisions |")
          .replace("--- |\n| seed", "--- | --- |\n| seed")
          .replace(
            "pending | | no | | | | |",
            'needs-owner | feat-x | yes: Pick color? | | | | | [{"at":"2026-12-25T12:00:00+00:00","question":"Pick color?","text":"blue"}] |',
          ),
      },
      reason: "plan outside the scanned folder",
    },
    {
      name: "invalid harness alias key",
      args: surface,
      assets: assets(pool("claude", "aliases:", "  _bad: [alt]"), pool("codex")),
      reason: "provider aliases by harness",
    },
    {
      name: "stale follow-up note",
      args: surface,
      assets: host.replace("after: " + future, "after: " + "2020-01-01T00:00:00+00:00"),
      reason: "a follow-up may be due",
    },
  ],
);

const localOffer = ["--available", "pool:local-model", ...ui.slice(2), "missing"];
const catalog = (score: string, strengths: string) =>
  "models:\n  - id: local-model\n    name: Local Model\n    family: local\n    cost: normal\n    rating: estimated\n" +
  `    scores: {low: ${score}}\n    strengths: ${strengths}\n`;

await compare(
  [],
  [
    {
      name: "custom continuation window",
      args: surface,
      assets: plain + "preferences:\n  history:\n    continuation_hours: 1\n",
      reason: "configured implementer history",
    },
    {
      name: "approved emergency effort",
      args: surface,
      assets: plain + "preferences:\n  approved_emergency: [claude-opus-5-5@max]\n",
      reason: "implementer emergency grants",
    },
    {
      name: "scalar strengths on a local UI candidate",
      args: localOffer,
      assets: assets(pool("pool")),
      home: { "catalog.local.yaml": catalog("51.5", "ui-ux-review") },
      reason: "model strengths need Python",
    },
    {
      name: "scientific notation in a preference note",
      args: localOffer,
      assets: assets(pool("pool")) + "preferences:\n  tier_floors: {T2: 0}\n",
      home: { "catalog.local.yaml": catalog("0.00001", "[coding]") },
      reason: "score spelling needs Python",
    },
  ],
);
