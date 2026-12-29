// Differential parity of `select --role orchestrator`.
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";

const offers = "claude:claude-opus-5-5,claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const ladder = (coordination: string, pairs = offers, ...more: string[]): string[] => [
  "--available",
  pairs,
  "--role",
  "orchestrator",
  "--coordination",
  coordination,
  ...more,
];
const past = "2001-01-01T00:00:00+00:00";
const future = "2099-01-01T00:00:00+00:00";
const group = (...lines: string[]): string =>
  assets(
    pool(
      "claude",
      "groups:",
      "  - name: big",
      "    models: [claude-opus-5-5]",
      ...lines.map((line) => "    " + line),
    ),
    pool("codex"),
  );
const local = (id: string, scores: string, cost = "cheap"): string =>
  [
    `  - id: ${id}`,
    "    family: zeta",
    `    cost: ${cost}`,
    "    rating: rated",
    `    scores: {${scores}}`,
  ].join("\n");
const catalogLocal = (...rows: string[]): Record<string, string> => ({
  "catalog.local.yaml": ["models:", ...rows, ""].join("\n"),
});
/** A ladder of two local offers whose switch does not escalate, so both scores are printed. */
const tinyScores = (top: string, other: string) => ({
  args: ladder("1", "a:local-top,b:local-low"),
  assets: plain + "preferences:\n  tier_floors: {T2: 0}\n",
  home: catalogLocal(
    local("local-top", `low: ${top}`),
    local("local-low", `low: ${other}`, "normal"),
  ),
});

const rejected = Array.from({ length: 11 }, (_, i) => `pool${i}:unknown`);
const blockedPools = Array.from({ length: 10 }, (_, i) => `blocked${i}`);

const stamp = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString().slice(0, 19) + "+00:00";
const spare = assets(
  pool(
    "first",
    "aliases: [alt]",
    `windows: [{window: 7d, used_percent: 20, resets_at: ${stamp(60)}, observed_at: ${stamp(-5)}}]`,
  ),
  pool("second"),
);

const ranked: Case[] = [
  { name: "local ref query", args: ladder("1", offers, "--ref", "x"), assets: plain },
  {
    name: "default phase effort keeps the current route alongside the spare quota advisory",
    args: ladder(
      "1",
      "alt:claude-opus-5-5,second:gpt-6-2-sol",
      "--phase",
      "supervise",
      "--current",
      "alt:claude-opus-5-5@high",
    ),
    assets: spare,
    python:
      "note: phase effort is off (preferences.orchestrator.phase_effort); stay on alt/claude-opus-5-5 @ high\naction:",
  },
  {
    name: "spare quota precedes a candidate note",
    args: ladder("1", "alt:claude-opus-5-5,second:unknown-x"),
    assets: spare,
    python: "advisory: quota pacing projects spare quota",
  },
  {
    name: "spare quota follows the provider switch and ignored flags",
    args: ladder("1", "alt:claude-opus-5-5,second:gpt-6-2-sol,second:unknown-x", "--risk", "low"),
    assets: spare,
    python: "advisory: quota pacing projects spare quota",
  },
  {
    name: "ledger",
    args: ladder("1"),
    assets: plain,
    env: { AO_LEDGER_CACHE: "0" },
    home: { "ledger.jsonl": "" },
  },

  { name: "coordination of 4300 digits", args: ladder("0".repeat(4300)), assets: plain },
  {
    name: "coordination past the integer digit limit is refused",
    args: ladder("0".repeat(4301)),
    assets: plain,
  },
  { name: "smallest decimal score in the note", ...tinyScores("60.5", "0.0001") },
  {
    name: "candidate cap without a provider switch",
    args: ladder("1", ["claude:claude-sonnet-5-5", ...rejected].join(",")),
    assets: plain,
    python: "… 1 more (rerun with --full)",
  },
  {
    name: "candidate cap before a non-escalating provider switch note",
    ...tinyScores("60.5", "45.5"),
    args: ladder("1", ["a:local-top", "b:local-low", ...rejected].join(",")),
    python: "… 1 more (rerun with --full)\nnote: provider switch is not an escalation",
  },
  {
    name: "a non-escalating provider switch note counts toward the line cap",
    ...tinyScores("60.5", "45.5"),
    args: ladder(
      "1",
      ["a:local-top", "b:local-low", ...blockedPools.map((id) => `${id}:local-top`)].join(","),
    ),
    assets:
      assets(
        ...blockedPools.map((id) =>
          pool(id, `groups: [{name: ${id}, models: [local-top], status: exhausted}]`),
        ),
      ) + "preferences:\n  tier_floors: {T2: 0}\n",
    python:
      "note: group blocked9 exhausted: blocked9:local-top\n… 1 more (rerun with --full)\naction:",
  },
  ...["0", "1", "2"].map((coordination) => ({
    name: `coordination ${coordination}`,
    args: ladder(coordination),
    assets: plain,
  })),
  { name: "one provider", args: ladder("1", "claude:claude-sonnet-5-5"), assets: plain },
  {
    name: "discovery order and joined flag",
    args: [
      "--available=codex:gpt-6-2-sol, claude:claude-opus-5-5",
      "--role=orchestrator",
      "--coordination=02",
    ],
    assets: plain,
  },
  {
    name: "ignored complexity and risk",
    args: ladder("2", offers, "--complexity", "hard", "--risk", "high"),
    assets: plain,
  },
  {
    name: "pool status and policy",
    args: ladder("2"),
    assets: assets(
      "  - id: claude\n    status: low\n    policy: spend-first",
      pool("codex", "policy: ending"),
    ),
  },
  {
    name: "pool efforts",
    args: ladder("1"),
    assets: assets(pool("claude", "efforts: [low, medium]"), pool("codex", "efforts: [high]")),
  },
  {
    name: "exhausted pool",
    args: ladder("1"),
    assets: assets(
      `  - id: claude\n    status: exhausted\n    exhausted_until: ${future}`,
      pool("codex"),
    ),
  },
  {
    name: "expired exhaustion",
    args: ladder("1"),
    assets: assets(
      `  - id: claude\n    status: exhausted\n    exhausted_until: ${past}`,
      pool("codex"),
    ),
  },
  { name: "exhausted group", args: ladder("1"), assets: group("status: exhausted") },
  {
    name: "locked model",
    args: ladder("1"),
    assets: group("exhausted_models:", `  claude-opus-5-5: ${future}`),
  },
  {
    name: "avoided model and tier floors",
    args: ladder("2"),
    assets:
      plain + "preferences:\n  tier_floors: {T3: 40}\n  models:\n    avoid: [claude-sonnet-5-5]\n",
  },
  {
    name: "coordinator, emergency, unrated and unlisted offers",
    args: ladder(
      "2",
      "x:gemini-pro-orchestrator-neon,x:gpt-6-3-astra,x:nope,x:gpt-oss-120b,codex:gpt-6-2-sol",
    ),
    assets: plain,
  },
  {
    name: "provider switch that does not escalate",
    args: ladder("1", "a:local-top,b:local-low"),
    assets: plain,
    home: catalogLocal(local("local-top", "low: 60.5"), local("local-low", "low: 45.5", "normal")),
  },
  {
    name: "repo policy and GIT_DIR",
    args: ladder("2"),
    assets: plain,
    files: { ".agents/orchestration.md": "# Orchestration policy\n\n- Models: claude-opus-5-5\n" },
    repo: { "AGENTS.md": "# Agents\n" },
    env: { GIT_DIR: "../repo/.git", GIT_WORK_TREE: "../repo" },
    git: true,
  },
  {
    name: "harness markers with an empty plans directory",
    args: ladder("1"),
    assets: plain,
    env: { T3CODE_THREAD_ID: "thread-1", CLAUDECODE: "1" },
  },
  {
    name: "three rungs and truncation",
    args: ladder("0", "c:claude-haiku-5-5,c:claude-sonnet-5-5,c:claude-opus-5-5,codex:gpt-6-luna"),
    assets: plain,
  },
  {
    name: "reserve pool on the other provider",
    args: ladder("1"),
    assets: assets(pool("claude", "policy: preserve"), pool("codex")),
  },
  {
    name: "unrated efforts below the cap",
    args: ladder("1", "a:local-weak,b:claude-sonnet-5-5"),
    assets: plain,
    home: catalogLocal(local("local-weak", "low: 10.5")),
  },
  {
    name: "plans with no switch",
    args: ladder("1", "claude:claude-sonnet-5-5"),
    assets: plain,
    home: { "plans/a.md": "# a\n" },
  },
  {
    name: "plans may name the coordinator",
    args: ladder("1"),
    assets: plain,
    home: {
      "plans/a.md": [
        "# a",
        "",
        "Owner thread: thread-1",
        "Reports to: thread-2",
        "",
        "## Current state",
        "",
      ].join("\n"),
    },
    env: { T3CODE_THREAD_ID: "thread-1" },
    python: "ask coordinator thread-2",
  },
  {
    name: "implementer conflict",
    args: ladder("1", offers, "--implementer", "claude-opus-5-5"),
    assets: plain,
  },
  {
    name: "missing coordination",
    args: ["--available", offers, "--role", "orchestrator"],
    assets: plain,
  },
];

const deferred: Case[] = [
  {
    name: "configured phase effort can switch in place",
    args: ladder("1", offers, "--phase", "supervise", "--current", "claude:claude-opus-5-5@high"),
    assets: plain + "preferences:\n  orchestrator:\n    phase_effort: on\n",
    python: "switch the orchestrator in place",
  },
  {
    name: "current route missing from discovery",
    args: ladder(
      "1",
      offers,
      "--phase",
      "supervise",
      "--current",
      "elsewhere:claude-opus-5-5@high",
    ),
    assets: plain,
    python: "fix --current using the current harness discovery",
  },
  {
    name: "full candidate notes",
    args: ladder("1", ["claude:claude-sonnet-5-5", ...rejected].join(","), "--full"),
    assets: plain,
    python: "  note: pool10:unknown: not in catalog",
  },
  ...(
    [
      ["matching risk", "risk: [high]", "a:gpt-6-3-astra,b:claude-opus-5-5"],
      ["unoffered target", "risk: [high]", "b:claude-opus-5-5"],
      ["conditional complexity", "complexity: [hard]", "b:claude-opus-5-5"],
    ] as const
  ).map(([name, when, available]) => ({
    name: "conditional ladder grant: " + name,
    args: ladder(
      "1",
      available,
      "--risk",
      "high",
      ...(name === "conditional complexity" ? ["--complexity", "hard"] : []),
    ),
    assets:
      assets(pool("a"), pool("b")) +
      `preferences: {approved_emergency: [{target: gpt-6-3-astra, when: {${when}}}]}\n`,
    reason: "a pending grant",
    python: "launch the orchestrator on",
  })),
  ...["0.000099", "0.00005"].map((score) => ({
    name: `scientific score ${score} in the note`,
    ...tinyScores("60.5", score),
    python: `score ${Number(score).toExponential().replace("e-5", "e-05")} <= ladder top 60.5`,
  })),
  {
    name: "scientific score on both sides of the note",
    ...tinyScores("0.00006", "0.00005"),
    python: "score 5e-05 <= ladder top 6e-05",
  },
  {
    name: "integer score in the switch note",
    args: ladder("1", "a:local-top,b:local-low"),
    assets: plain,
    home: catalogLocal(local("local-top", "low: 60.0"), local("local-low", "low: 45.0", "normal")),
    python: "score 45.0 <= ladder top 60.0",
  },
  {
    name: "score past the integer cap",
    args: ladder("1", "a:local-top"),
    assets: plain,
    home: catalogLocal(local("local-top", "low: 2147483648")),
  },
  {
    name: "floor past the integer cap",
    args: ladder("0"),
    assets: plain + "preferences:\n  tier_floors: {T1: 2147483648}\n",
  },
  {
    name: "no offer meets the tier",
    args: ladder("2", "x:nope"),
    assets: plain,
    python: "no tier match",
  },
  {
    name: "every pool exhausted",
    args: ladder("1", "claude:claude-opus-5-5"),
    assets: assets("  - id: claude\n    status: exhausted"),
    python: "action: hold",
  },
  {
    name: "reserve start",
    args: ladder("1", "claude:claude-opus-5-5"),
    assets: assets(pool("claude", "policy: preserve")),
  },
  {
    name: "two routes to one model",
    args: ladder("1", "a:gpt-6-2-sol,a:openai/gpt-6-2-sol"),
    assets: plain,
  },
  ...["", " "].map((blank) => ({
    name: `blank avoided model ${JSON.stringify(blank)}`,
    args: ladder("1"),
    assets: plain + `preferences:\n  models:\n    avoid: ["${blank}"]\n`,
    python: "preferences.models.avoid",
  })),
  {
    name: "orchestrator preferences",
    args: ladder("1"),
    assets: plain + "preferences:\n  orchestrator:\n    max_effort: medium\n",
  },
  {
    name: "assets path with ..",
    args: ladder("1"),
    assets: plain,
    assetsAt: "../home/assets.yaml",
  },
  { name: "assets path with a slash", args: ladder("1"), assets: plain, assetsAt: "assets.yaml/" },
  {
    name: "GIT_DIR names a checkout with an unreadable policy",
    args: ladder("1"),
    assets: plain,
    repo: { "AGENTS.md/x": "" },
    env: { GIT_DIR: "../repo/.git", GIT_WORK_TREE: "../repo" },
    python: "repair the policy",
  },
  ...["--run-id", "--phase"].map((flag) => ({
    name: `recording flag ${flag}`,
    args: ladder("1", offers, flag, flag === "--phase" ? "plan" : "x"),
    assets: plain,
  })),
];

// Python refuses a bad rubric before it ranks, and so does the port.
ranked.push({
  name: "a refused rubric",
  args: ladder("1", offers, "--rubric", "x"),
  assets: plain,
});

await compare(ranked, deferred);
