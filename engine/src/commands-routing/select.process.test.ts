// Differential parity of the `select` implementer and reviewer ranking.
import { assets, compare, plain, pool, type Case } from "./select-sandbox.process.test.ts";

const offers = "claude:claude-opus-5-5,claude:claude-sonnet-5-5,codex:gpt-6-2-sol";
const work = (complexity: string, risk: string, ...more: string[]): string[] => [
  "--available",
  offers,
  "--complexity",
  complexity,
  "--risk",
  risk,
  ...more,
];
const reviewerOf = (implementer: string, risk = "low", complexity = "standard"): string[] =>
  work(complexity, risk, "--implementer", implementer);
const offering = (pairs: string, ...more: string[]): string[] => [
  "--available",
  pairs,
  "--complexity",
  "standard",
  "--risk",
  "low",
  ...more,
];

const past = "2001-01-01T00:00:00+00:00";
const future = "2099-01-01T00:00:00+00:00";
const exhausted = (until: string): string =>
  ["  - id: claude", "    status: exhausted", "    exhausted_until: " + until, pool("codex")].join(
    "\n",
  );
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
const policyText = [
  "# Orchestration policy",
  "",
  "- Review: cross-family",
  "- High risk: src/**",
  "- Models: claude-opus-5-5",
  "- Review-options: nonsense",
  "- Skill-version: 99.0.0",
  "",
].join("\n");
const local = [
  "models:",
  "  - id: local-next",
  "    family: zeta",
  "    cost: normal",
  "    rating: rated",
  "    scores: {low: 41, medium: 52.5}",
  "    replaces: gpt-6-2-sol",
  "",
].join("\n");

const ranked: Case[] = [
  { name: "reference outside Git", args: work("standard", "low", "--ref", "PR-1"), assets: plain },
  {
    name: "unreadable repo policy",
    args: work("standard", "low"),
    assets: plain,
    links: { "../work/AGENTS.md": "nowhere" },
  },
  {
    name: "valid model routing policy",
    args: reviewerOf("codex:gpt-6-2-sol"),
    assets: plain,
    files: {
      ".agents/orchestration.md":
        "# Orchestration policy\n\n- Models: UI/UX work and visual review → family:anthropic (owner preference)\n",
    },
  },
  {
    name: "provider aliases",
    args: work("standard", "low"),
    assets: assets(pool("claude", "aliases: [c]")),
  },

  {
    name: "quota windows",
    args: work("standard", "low"),
    assets: assets(pool("claude", `resets_at: ${future}`)),
  },

  {
    name: "local successor breaks a tie",
    args: offering("codex:gpt-6-2-sol,codex:local-next"),
    assets: plain,
    home: { "catalog.local.yaml": local },
  },

  {
    name: "fractional floor printed in the ladder",
    args: ["--available", offers, "--role", "orchestrator", "--coordination", "1"],
    assets: plain + "preferences: {tier_floors: {T2: 40.5}}\n",
  },
  {
    name: "fractional floor for implementer",
    args: work("standard", "low"),
    assets: plain + "preferences: {tier_floors: {T2: 40.5}}\n",
  },
  {
    name: "UTF-8 BOM and CRLF",
    args: work("standard", "low"),
    assets: "\ufeff" + plain.replaceAll("\n", "\r\n"),
  },
  {
    name: "Unicode comments and indicators",
    args: work("standard", "low"),
    assets: plain.replace("version: 1", "version: 1 # café. ! & * > | ? % version: 2.0"),
  },
  {
    name: "quoted indicators and literal hash",
    args: work("standard", "low"),
    assets: plain + `updated: "!50% # café > | & * ?"\n`,
  },
  {
    name: "single quoted model names",
    args: work("standard", "low"),
    assets: plain + "preferences: {models: {avoid: ['!unused', 'other', '50%']}}\n",
  },
  {
    name: "string keys in effort map",
    args: work("standard", "low"),
    assets: assets(
      pool("claude", "model_efforts: {on: [high], ~: [low], 10: [medium]}"),
      pool("codex"),
    ),
  },
  { name: "document markers", args: work("standard", "low"), assets: "---\n" + plain + "...\n" },
  {
    name: "split ledger part",
    args: work("standard", "low"),
    assets: plain,
    env: { AO_LEDGER_CACHE: "0" },
    home: { "ledger.usage.jsonl": "" },
  },
  {
    name: "empty ledger",
    args: work("standard", "low"),
    assets: plain,
    env: { AO_LEDGER_CACHE: "0" },
    home: { "ledger.jsonl": "" },
  },
  { name: "implementer", args: work("standard", "low"), assets: plain },
  { name: "no pools configured", args: work("trivial", "low"), assets: "version: 1\n" },
  { name: "implementer high risk", args: work("standard", "high"), assets: plain },
  {
    name: "explicit implementer",
    args: work("hard", "low", "--role", "implementer"),
    assets: plain,
  },
  { name: "reviewer of another family", args: reviewerOf("claude-opus-5-5"), assets: plain },
  {
    name: "explicit reviewer prints the report contract",
    args: [...reviewerOf("gpt-6-2-sol"), "--role", "reviewer"],
    assets: plain,
  },
  {
    name: "implementer spelled with route and effort",
    args: reviewerOf("claude/claude-opus-5-5 @ high"),
    assets: plain,
  },
  {
    name: "status low and pool policies",
    args: work("hard", "medium"),
    assets: assets(
      "  - id: claude\n    status: low\n    policy: spend-first",
      pool("codex", "policy: ending"),
    ),
  },
  {
    name: "exhausted pool is noted",
    args: work("standard", "low"),
    assets: assets(exhausted(future)),
  },
  {
    name: "expired exhaustion is noted",
    args: work("standard", "low"),
    assets: assets(exhausted(past)),
  },
  { name: "exhausted group", args: work("standard", "low"), assets: group("status: exhausted") },
  {
    name: "locked model",
    args: work("standard", "low"),
    assets: group("exhausted_models:", `  claude-opus-5-5: ${future}`),
  },
  {
    name: "expired lock",
    args: work("standard", "low"),
    assets: group("exhausted_models:", `  claude-opus-5-5: ${past}`),
  },
  {
    name: "avoided model",
    args: work("standard", "low"),
    assets: plain + "preferences:\n  models:\n    avoid: [gpt-6-2-sol]\n",
  },
  {
    name: "group name keeps its spaces",
    args: work("standard", "low"),
    assets: assets(
      pool(
        "claude",
        "groups:",
        '  - name: " padded "',
        "    models: [claude-opus-5-5]",
        "    status: exhausted",
      ),
      pool("codex"),
    ),
  },
  {
    name: "offer with a spaced colon",
    args: offering("x: nope,codex:gpt-6-2-sol"),
    assets: plain,
  },
  {
    name: "policy that is a directory below the checkout root",
    args: work("standard", "low"),
    assets: plain,
    files: { "pkg/AGENTS.md/x": "" },
    cwd: "pkg",
    git: true,
  },
  {
    name: "avoided pool and pay-per-use",
    args: offering("claude:claude-opus-5-5,codex:gpt-6-2-sol,other:gpt-6-1-terra"),
    assets:
      assets(pool("claude", "policy: avoid"), pool("codex"), pool("other", "pay_per_use: true")) +
      "preferences:\n  pay_per_use: ask\n",
  },
  {
    name: "emergency, unrated and unlisted offers",
    args: offering("x:gpt-6-3-astra,x:claude-fable-5-2,x:nope,codex:gpt-6-2-sol,x:gpt-oss-120b"),
    assets: plain,
  },
  {
    name: "tier floors and unrated efforts",
    args: offering("x:gpt-oss-120b,codex:gpt-6-2-sol"),
    assets: plain + "preferences:\n  tier_floors: {T2: 50}\n  below_tier: wait\n",
  },
  {
    name: "comments and flow mappings",
    args: work("standard", "low"),
    assets: "# pools\nversion: 1 # one\nproviders:\n  - {id: claude, status: ok}\n",
  },
  {
    name: "repo policy does not change the ranking",
    args: work("standard", "high"),
    assets: plain,
    files: { ".agents/orchestration.md": policyText, "AGENTS.md": "# Agents\n" },
    git: true,
  },
  {
    name: "harness markers",
    args: reviewerOf("claude-opus-5-5"),
    assets: plain,
    env: { T3CODE_THREAD_ID: "thread-1", CLAUDECODE: "1" },
  },
  {
    name: "plans without a ref",
    args: work("standard", "low"),
    assets: plain,
    home: { "plans/a.md": "# a\n" },
  },
  { name: "a refusal with assets", args: ["--available", offers], assets: plain },
  { name: "empty offers with assets", args: ["--available", ","], assets: plain },
  {
    name: "same model, fresh context",
    args: offering("claude:claude-opus-5-5", "--implementer", "claude-opus-5-5"),
    assets: plain,
  },
  {
    name: "same family, different model",
    args: offering("claude:claude-sonnet-5-5", "--implementer", "claude-opus-5-5"),
    assets: plain,
  },
  {
    name: "reserve pool is noted as unpaced",
    args: work("trivial", "low"),
    assets: assets(pool("claude", "policy: preserve"), pool("codex", "policy: preserve")),
  },
  { name: "unknown implementer", args: reviewerOf("nobody-9"), assets: plain },
  {
    name: "reserve beside an exhausted pool",
    args: work("standard", "low"),
    assets: assets(pool("claude", "policy: preserve"), "  - id: codex\n    status: exhausted"),
  },
  {
    name: "a vendor-qualified route beside the plain one",
    args: offering("a:gpt-6-2-sol,a:openai/gpt-6-2-sol"),
    assets: plain,
  },
];

const deferred: Case[] = [
  ...["\u088f", "\u1acf", "\u{1faea}"].map((model) => ({
    name: `avoid depends on Python Unicode tables U+${model.codePointAt(0)?.toString(16)}`,
    args: work("standard", "low"),
    assets: plain + `preferences: {models: {avoid: ["${model}"]}}\n`,
    reason: "assets shape",
  })),
  ...[
    { LC_ALL: "C", PYTHONUTF8: "0" },
    { PYTHONIOENCODING: "ascii" },
    { PYTHONIOENCODING: "latin1" },
  ].map((env) => ({
    name: `non-ASCII group output under ${JSON.stringify(env)}`,
    args: work("standard", "low"),
    assets: group("status: exhausted").replace("name: big", "name: café"),
    env,
    reason: "assets shape",
  })),
  {
    name: "non-ASCII group model",
    args: work("standard", "low"),
    assets: group("status: ok").replace("models: [claude-opus-5-5]", "models: [café]"),
    reason: "assets shape",
  },
  {
    name: "non-ASCII model effort key",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {café: [low]}"), pool("codex")),
    reason: "assets shape",
  },
  {
    name: "non-ASCII exhaustion key",
    args: work("standard", "low"),
    assets: group("exhausted_models:", `  café: ${future}`),
    reason: "assets shape",
  },
  {
    name: "configured Python integer limit",
    args: work("standard", "low"),
    assets: plain.replace("version: 1", "version: " + "0".repeat(640) + "1"),
    env: { PYTHONINTMAXSTRDIGITS: "640" },
    reason: "assets text form",
  },
  {
    name: "floor printed with an exponent by Python",
    python: "action: dispatch",
    args: work("standard", "low"),
    assets: plain + "preferences: {tier_floors: {T2: 0.00001}}\n",
    reason: "assets text form",
  },
  {
    name: "overwritten string key in flow map",
    python: "action: dispatch",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {~: [low], '~': [high]}")),
    reason: "assets key form",
  },
  {
    name: "ignored block after flow root",
    python: "action: dispatch",
    args: work("standard", "low"),
    assets: "{version: 1}\n" + plain,
    reason: "assets key form",
  },
  {
    name: "unquoted tag",
    python: "action: dispatch",
    args: work("standard", "low"),
    assets: plain + "updated: !tag value\n",
    reason: "assets text form",
  },
  {
    name: "decimal floor",
    python: "action: dispatch",
    args: work("standard", "low"),
    assets: plain + "preferences: {tier_floors: {T2: 1.0}}\n",
    reason: "assets text form",
  },
  {
    name: "invalid UTF-8 comment",
    python: "restore read access",
    args: work("standard", "low"),
    assets: null,
    home: { "assets.yaml": Buffer.concat([Buffer.from(plain + "# "), Buffer.from([255])]) },
  },
  {
    name: "null scalar in avoid",
    python: "expected a list of non-empty strings",
    args: work("standard", "low"),
    assets: plain + "preferences: {models: {avoid: [~]}}\n",
    reason: "assets shape",
  },
  ...["", " ", "\t", "\u00a0"].map((blank) => ({
    name: `blank avoided model ${JSON.stringify(blank)}`,
    args: work("standard", "low"),
    assets: plain + `preferences:\n  models:\n    avoid: ["${blank}"]\n`,
    python: "preferences.models.avoid",
  })),
  {
    name: "blank group model",
    args: work("standard", "low"),
    assets: assets(pool("claude", "groups:", "  - name: big", '    models: [" "]'), pool("codex")),
  },
  {
    name: "GIT_DIR names a checkout with an unreadable policy",
    args: work("standard", "low"),
    assets: plain,
    repo: { "AGENTS.md/x": "" },
    env: { GIT_DIR: "../repo/.git", GIT_WORK_TREE: "../repo" },
    python: "repair the policy",
  },
  {
    name: "cwd climbs out of a symlink",
    args: work("standard", "low"),
    assets: plain,
    repo: { "AGENTS.md/x": "", "sub/x": "" },
    links: { "../work/link": "../repo/sub" },
    cwd: "link/..",
    python: "repair the policy",
  },
  {
    name: "local scores past the integer cap",
    args: offering("x:local-a,x:local-b"),
    assets: plain,
    home: {
      "catalog.local.yaml": [
        "models:",
        ...["a", "b"].flatMap((id, at) => [
          `  - id: local-${id}`,
          "    family: zeta",
          "    cost: cheap",
          "    rating: rated",
          `    scores: {low: ${["9007199254740993", "9007199254740992"][at]}}`,
        ]),
        "",
      ].join("\n"),
    },
    python: "x/local-b @ low",
  },
  {
    name: "degraded below the tier",
    args: reviewerOf("claude-opus-5-5", "high", "hard"),
    assets: assets(pool("claude", "efforts: [low]"), pool("codex", "efforts: [low, medium]")),
  },
  {
    name: "dangling ledger",
    args: work("standard", "low"),
    assets: plain,
    links: { "ledger.jsonl": "x" },
  },
  { name: "ignored coordination", args: work("hard", "low", "--coordination", "1"), assets: plain },
  { name: "run id", args: work("standard", "low", "--run-id", "auto"), assets: plain },
  { name: "nothing meets the tier", args: offering("x:nope"), assets: plain },
  {
    name: "high risk review may wait",
    args: reviewerOf("claude-opus-5-5", "high"),
    assets: assets(pool("claude", "efforts: [low]"), "  - id: codex\n    status: exhausted"),
  },
  { name: "unknown key", args: work("standard", "low"), assets: plain + "harnesses: {}\n" },
  { name: "repeated key", args: work("standard", "low"), assets: plain + "version: 1\n" },
  {
    name: "repeated flow key",
    args: work("standard", "low"),
    assets: "version: 1\nproviders:\n  - {id: claude, status: exhausted, status: ok}\n",
  },
  {
    name: "repeated pool",
    args: work("standard", "low"),
    assets: assets(pool("claude"), pool("Claude")),
  },
  {
    name: "repeated effort",
    args: work("standard", "low"),
    assets: assets(pool("claude", "efforts: [low, low]")),
  },
  { name: "anchor", args: work("standard", "low"), assets: "version: &v 1\n" },
  { name: "decimal version", args: work("standard", "low"), assets: "version: 1.0\n" },
  {
    name: "floor past the integer cap",
    args: work("standard", "low"),
    assets: plain + "preferences:\n  tier_floors: {T1: 2147483648}\n",
  },
  {
    name: "date-only exhaustion",
    args: work("standard", "low"),
    assets: assets(exhausted("2099-01-01")),
  },
  {
    name: "preferred family",
    args: work("standard", "low"),
    assets: plain + "preferences:\n  implementer_family: anthropic\n",
  },
  {
    name: "assets path with ..",
    args: work("standard", "low"),
    assets: plain,
    assetsAt: "../home/assets.yaml",
  },
  {
    name: "assets path with a slash",
    args: work("standard", "low"),
    assets: plain,
    assetsAt: "assets.yaml/",
  },
];

await compare(ranked, deferred);
