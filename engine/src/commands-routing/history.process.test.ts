// Differential parity of `select` over a ledger: cooldowns, and the implementer's calibration.
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";

const offers = "claude:claude-opus-5-5,claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const work = (...more: string[]): string[] => [
  "--available",
  offers,
  "--complexity",
  "standard",
  "--risk",
  "low",
  ...more,
];
// Off UTC, so a time without an offset tells the two readings apart.
process.env.TZ = "Asia/Kolkata";
const env = { AO_LEDGER_CACHE: "0", TZ: "Asia/Kolkata" };
const ago = (hours: number): string =>
  new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 19) + "+00:00";
const ledger = (...rows: object[]): Record<string, string> => ({
  "ledger.jsonl": rows.map((row) => JSON.stringify(row) + "\n").join(""),
});

/** One reviewed item of a rung: the evidence calibration reads. */
function item(n: number, provider: string, model: string, result: string): object[] {
  const about = { repo: "orchard", ref: `item-${n}`, run_id: `r${n}`, role: "implementer" };
  const rung = { provider, model, effort: "low", complexity: "standard", risk: "low" };
  return [
    { event: "select", ts: ago(48), ...about, ...rung },
    {
      event: "review-round",
      ts: ago(47),
      ...about,
      implementer: model,
      implementer_run: `r${n}`,
      implementer_effort: "low",
      complexity: "standard",
      risk: "low",
      result,
      head: `h${n}`,
      finding_classes: result === "clean" ? {} : { security: 2 },
    },
    { event: "complete", ts: ago(46), ...about, ...rung, outcome: "ok" },
  ];
}

const rungs = [
  ["claude", "claude-opus-5-5"],
  ["claude", "claude-sonnet-5-5"],
  ["codex", "gpt-6-2-sol"],
] as const;
/** `count` reviewed items per rung, all clean but those of `bad`. */
const judged = (bad: string, count = 6): object[] =>
  rungs.flatMap(([provider, model], at) =>
    Array.from({ length: count }, (_, n) =>
      item(at * 10 + n, provider, model, model === bad ? "findings" : "clean"),
    ).flat(),
  );
const mode = (value: string): string =>
  plain + `preferences:\n  selection: {calibration: "${value}"}\n`;
const cooling = (provider: string, model: string): object => ({
  event: "capacity",
  ts: ago(0.01),
  until: new Date(Date.now() + 1_830_000).toISOString().slice(0, 19) + "+00:00",
  provider,
  model,
  run_id: "c1",
});
/** Thirty minutes ahead on the local clock, written without an offset. */
const localSoon = new Date(Date.now() + (1_830 + 19_800) * 1000).toISOString().slice(0, 19);
const checks = (mismatches: string[]): object[] =>
  Array.from({ length: 7 }, (_, n) => ({
    event: "dispatch-check",
    ts: ago(7 - n),
    harness: "t3",
    provider_instance: "claude",
    result: mismatches.length > 0 ? "mismatch" : "ok",
    verified: mismatches.length === 0,
    mismatches,
  }));
const complete = (n: number, outcome = "ok", role?: string): object => ({
  event: "complete",
  ts: ago(1),
  repo: "orchard",
  ref: `done-${n}`,
  outcome,
  ...(role === undefined ? {} : { role }),
});

const over = (name: string, rows: object[], assetsText = plain, args = work()): Case => ({
  name,
  args,
  assets: assetsText,
  home: ledger(...rows),
  env,
});

const bad = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6-2-sol"];
const sol = "codex:gpt-6-2-sol@low";
const back = (n: number, effective = sol) => ({
  ...complete(n, "incomplete"),
  run_id: "run-" + n,
  effective,
});
const twice = [back(1), back(2)];
const configured = (options: string) => plain + "preferences:\n  select: {" + options + "}\n";
const block = { ...back(2), outcome: "blocked-design" };
const ranked: Case[] = [
  over("an early handback", [complete(1, "incomplete")]),
  over("a design block", [complete(1, "blocked-design")]),
  {
    ...over("handback threshold", twice),
    python: "note: demoted " + sol + " (2 early handbacks in 24h)",
  },
  over("handback stacked surface", twice, plain, work("--surface-rule", "stacked")),
  over("handback UI family", twice, plain, work("--ui", "--prefer-family", "anthropic")),
  over(
    "handback missing run",
    twice.map((row) => ({ ...row, run_id: null })),
  ),
  over("handback malformed effective replaces", [...twice, back(2, "bad")]),
  over("handback later completion leaves count", [...twice, { ...back(2), outcome: "ok" }]),
  over("handback duplicate run", [back(1), back(1)]),
  over("handback corrected rung", [...twice, back(2, "other:local@high")]),
  over("handback design block replaces incomplete", [...twice, block]),
  over("handback outside window does not replace", [...twice, { ...block, ts: ago(25) }]),
  over("handback future excluded", [back(1), { ...back(2), ts: ago(-1) }]),
  over("handback run across repos", [back(1), { ...back(1), repo: "second" }]),
  over("handback across refs", [back(1), { ...back(1), ref: "other" }]),
  over("handback slash and catalog spelling", [back(1), back(2, "codex/GPT-6-2-SOL @ LOW")]),
  over("handback wrong effort", [back(1), back(2, "codex:gpt-6-2-sol@high")]),
  over("handback reviewer ignored", [back(1), { ...back(2), role: "reviewer" }]),
  over("handback calibration on", [...twice, ...judged("claude-sonnet-5-5")], mode("on")),
  over("handback calibration advisory", [...twice, ...judged("claude-sonnet-5-5")]),
  over("handback disabled", twice, configured("early_handback_limit: 0")),
  over("handback custom window", twice, configured("early_handback_window_hours: 4")),
  {
    ...over(
      "handback opt-in design block",
      [block],
      configured("early_handback_limit: 1, count_design_blocks: true"),
    ),
    python: "note: demoted " + sol,
  },
  {
    ...over(
      "handback cannot change reviewer family",
      twice,
      plain,
      work("--implementer", "claude-opus-5-5"),
    ),
    python: "codex/gpt-6-2-sol",
  },
  over("the orchestrator ladder", [complete(1)], plain, [
    "--available",
    offers,
    "--role",
    "orchestrator",
    "--coordination",
    "1",
  ]),

  over(
    "five finished items",
    [1, 2, 3, 4, 5].map((n) => complete(n)),
  ),
  over("advisory over a long history", judged("gpt-6-2-sol")),
  {
    ...over("a quarantined capability", checks(["effort"])),
    env: { ...env, T3CODE_THREAD_ID: "t-1" },
    python: "quarantined until five consecutive verified checks",
  },

  over("a ledger that judges nothing", [complete(1)]),
  over("an empty ledger", []),
  ...bad.flatMap((model) =>
    ["advisory", "auto", "on"].map((value) =>
      over(`${value}: findings on ${model}`, judged(model, 1), mode(value)),
    ),
  ),
  ...bad.map((model) => over(`on over a long history: ${model}`, judged(model), mode("on"))),
  over("advisory by default", judged("claude-sonnet-5-5", 1)),
  over("calibration off", judged("claude-sonnet-5-5", 1), mode("off")),
  over(
    "coverage below minimum",
    item(1, "codex", "gpt-6-2-sol", "clean").map((row) => ({
      ...row,
      complexity: undefined,
      risk: undefined,
    })),
  ),
  over("a cooling implementer", [cooling("claude", "claude-sonnet-5-5")]),
  over(
    "a cooling reviewer",
    [cooling("claude", "claude-sonnet-5-5")],
    plain,
    work("--implementer", "gpt-6-2-sol"),
  ),
  over("a cooldown without an offset", [
    { ...cooling("claude", "claude-sonnet-5-5"), until: localSoon },
  ]),
  over("checks that matched", checks([])),
  over("unattributed capability evidence", [{ event: "friction", ts: ago(1), field: "effort" }]),
  over("a cooldown a success ended", [
    cooling("claude", "claude-sonnet-5-5"),
    { ...complete(1), ts: ago(0), provider: "claude", model: "claude-sonnet-5-5" },
  ]),
  over(
    "four finished items",
    [1, 2, 3, 4].map((n) => complete(n)),
  ),
  over(
    "finished items of other roles",
    [1, 2, 3, 4, 5, 6].map((n) => complete(n, "ok", "reviewer")),
  ),
  over(
    "a reviewer over handbacks and finished items",
    [complete(0, "incomplete"), ...[1, 2, 3, 4, 5].map((n) => complete(n))],
    plain,
    work("--implementer", "claude-opus-5-5"),
  ),
];

const deferred: Case[] = [
  {
    ...over("handback ambiguous timestamp", [...twice, { ...back(1), ts: "2024-01-01T24:00:00Z" }]),
    reason: "handback timestamp needs Python",
    python: "note: demoted",
  },
  {
    ...over("handback other select option", twice, configured("measured_cost: {enabled: false}")),
    reason: "a select preference",
    python: "note: demoted",
  },
  over("an identity correction", [{ event: "identity-correction", ts: ago(1) }]),
  { ...over("a damaged row", []), home: { "ledger.jsonl": "{\n" } },
];

const many = Array.from({ length: 11 }, (_, i) => "pool" + i);
ranked.push({
  ...over(
    "handback sorted and capped notes",
    many.flatMap((id, i) => [
      back(2 * i, id + ":gpt-6-2-sol@low"),
      back(2 * i + 1, id + ":gpt-6-2-sol@low"),
    ]),
    assets(...many.map((id) => pool(id))),
    [
      "--available",
      many
        .toReversed()
        .map((id) => id + ":gpt-6-2-sol")
        .join(","),
      ...work().slice(2),
    ],
  ),
  python: "… 1 more (rerun with --full)",
});
const aliased = assets(pool("first", "aliases: [alt]"), pool("second"));
const sonnet = "claude-sonnet-5-5";
const measured = Array.from({ length: 10 }, (_, n) => {
  const provider = n < 5 ? "alt" : "second";
  const about = {
    repo: "orchard",
    ref: "cost-" + n,
    ts: ago(1),
    role: "implementer",
    complexity: "standard",
    risk: "low",
    run_id: "cost-" + n,
  };
  return [
    { ...about, event: "select", provider, model: sonnet, effort: "high" },
    { ...about, event: "complete", outcome: n < 5 ? "rework" : "ok" },
  ];
}).flat();
const mismatch = Array.from({ length: 12 }, (_, n) => ({
  event: "dispatch-check",
  ts: ago(n + 1),
  harness: "t3",
  provider: "alt",
  result: "mismatch",
  mismatches: ["effort"],
}));
const epoch = ago(96).slice(0, 10);
const discounted = Array.from({ length: 6 }, (_, n) =>
  (n < 3 ? item(n, "alt", "local-ep", "clean") : item(n, "second", "gpt-6-2-sol", "findings")).map(
    (row, i) => ({ ...row, ts: ago((n < 3 ? 144 : 48) - i) }),
  ),
).flat();
ranked.push(
  over(
    "handback separates measured slots",
    [...measured, back(1, "second:" + sonnet + "@high"), back(2, "second:" + sonnet + "@high")],
    aliased,
    ["--available", "alt:" + sonnet + ",second:" + sonnet, ...work().slice(2)],
  ),
);
for (const route of ["alt", "first"]) {
  const args = (a: string, b: string) => [
    "--available",
    route + ":" + a + ",second:" + b,
    ...work().slice(2),
  ];
  ranked.push(
    {
      ...over("alias cost " + route, measured, aliased, args(sonnet, sonnet)),
      python: "dispatch " + (route === "alt" ? "second" : "first") + "/",
    },
    {
      ...over("alias quarantine " + route, mismatch, aliased, args("claude-opus-5-5", sonnet)),
      env: { ...env, T3CODE_THREAD_ID: "t-1" },
      python: route === "alt" ? "t3/alt effort quarantined" : "dispatch second/",
    },
    {
      ...over("alias discount " + route, discounted, aliased, args("local-ep", "gpt-6-2-sol")),
      home: {
        ...ledger(...discounted),
        "catalog.local.yaml": `models:\n  - id: local-ep\n    name: Local\n    family: openai\n    cost: normal\n    rating: estimated\n    prior_epoch: "${epoch}"\n    scores: {low: 45}\n`,
      },
      python: route === "alt" ? "snapshot discount on 3 attempt(s)" : "calibration would pick",
    },
  );
}
deferred.push({
  name: "no git with unreadable policy",
  args: work(),
  assets: plain,
  files: { ".agents/orchestration.md/child": "" },
  env: { PATH: "" },
  reason: "checkout root",
  python: "repair the policy",
});
await compare(ranked, deferred);
