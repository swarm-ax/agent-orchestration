// Differential parity of the implementer forms of `select` over quarantined capabilities.
import { assets, compare, pool, type Case } from "./select-sandbox.process.test.ts";

const offers = [
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--complexity",
  "standard",
  "--risk",
  "low",
];
const surface = [...offers, "--surface-rule", "stacked"];
const ui = [...offers, "--ui", "--prefer-family", "anthropic"];
const uiMissing = [...offers, "--ui", "--prefer-family", "missing"];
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
const two = assets(pool("claude"), pool("codex"));
const t3 = { AO_LEDGER_CACHE: "0", T3CODE_THREAD_ID: "t-1" };

const ago = (hours: number): string =>
  new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 19) + "+00:00";
const jsonl = (rows: object[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const checks = (provider: string, fields: string[], extra: object = {}, newest = 1): object[] =>
  Array.from({ length: 7 }, (_, n) => ({
    event: "dispatch-check",
    ts: ago(newest + 6 - n),
    harness: "t3",
    provider_instance: provider,
    result: "mismatch",
    verified: false,
    mismatches: fields,
    ...extra,
  }));
const clean = (count: number): object[] =>
  Array.from({ length: count }, (_, n) => ({
    event: "dispatch-check",
    ts: ago(0.5 - n / 100),
    harness: "t3",
    provider_instance: "claude",
    result: "ok",
    verified: true,
    mismatches: [],
  }));

const over = (name: string, rows: object[], args = surface, env: Record<string, string> = t3) => ({
  name,
  args,
  assets: two,
  home: { "ledger.jsonl": jsonl(rows) },
  env,
});
const says = (spec: Case, python: string): Case => ({ ...spec, python });
const line = (stratum: string) =>
  `advisory: ${stratum} quarantined until five consecutive verified checks`;

const effort = checks("claude", ["effort"]);
const both = [...checks("codex", ["tool_use", "effort"]), ...checks("claude", ["service_tier"])];
const failures = effort.map((row) => ({ ...row, event: "failure" }));
const frictions = effort.map((row) => ({
  ...row,
  event: "friction",
  failure_class: "tool",
  capability_field: "tool_use",
}));

await compare(
  [
    says(over("stacked surface", effort), line("t3/claude effort")),
    says(over("UI family", effort, ui), line("t3/claude effort")),
    says(over("note after the advisory", effort, uiMissing), line("t3/claude effort")),
    says(
      {
        ...over("plan item", effort, plan),
        git: true,
        files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: garden\n" },
        home: { "plans/garden.md": garden, "ledger.jsonl": jsonl(effort) },
      },
      line("t3/claude effort"),
    ),
    says(over("the winner's pool first", both), line("t3/codex effort")),
    says(
      over("another pool when the winner is clean", checks("codex", ["tool_use", "effort"])),
      line("t3/codex effort"),
    ),
    says(
      over(
        "executed model named as model",
        checks("claude", ["model"], { provider_instance: undefined, provider: "claude" }),
      ),
      line("t3/claude executed_model"),
    ),
    says(
      over(
        "pool read from the effective rung",
        checks("claude", ["effort"], {
          provider_instance: undefined,
          effective: "claude:claude-opus-5-5@low",
        }),
      ),
      line("t3/claude effort"),
    ),
    says(
      over("codex harness", checks("claude", ["effort"], { harness: "codex" }), surface, {
        AO_LEDGER_CACHE: "0",
        CODEX_THREAD_ID: "c-1",
      }),
      line("codex/claude effort"),
    ),
    says(over("four clean checks leave it active", [...effort, ...clean(4)]), "quarantined"),
    over("five clean checks clear it", [...effort, ...clean(5)]),
    over("checks from the future", checks("claude", ["effort"], {}, -10)),
    over("another harness's evidence", checks("claude", ["effort"], { harness: "codex" })),
    over("a pool not offered", checks("spare", ["effort"])),
    over("too little evidence", effort.slice(0, 1)),
    over("no harness", effort, surface, { AO_LEDGER_CACHE: "0" }),
  ],
  [
    // The calibration join does not model these rows yet.
    {
      ...over("failures without a check", failures),
      reason: "capability evidence needs Python",
      python: line("t3/claude effort"),
    },
    {
      ...over("tool friction", frictions),
      reason: "capability evidence needs Python",
      python: line("t3/claude tool_use"),
    },
    {
      ...over("a week date", checks("claude", ["effort"], { ts: "2020-W01-1T00:00:00+00:00" })),
      reason: "capability evidence timestamp needs Python",
      python: line("t3/claude effort"),
    },
    {
      ...over(
        "a basic-format time",
        checks("claude", ["effort"], { ts: "20200101T000000Z" }),
        plan,
      ),
      git: true,
      files: { "AGENTS.md": "## Orchestration\n\n- Repo-name: garden\n" },
      home: {
        "plans/garden.md": garden,
        "ledger.jsonl": jsonl(checks("claude", ["effort"], { ts: "20200101T000000Z" })),
      },
      reason: "capability evidence timestamp needs Python",
    },
  ],
);
