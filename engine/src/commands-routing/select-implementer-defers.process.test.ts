import { assets, compare, plain, pool } from "./select-sandbox.process.test.ts";

const baseOffers = [
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--complexity",
  "standard",
  "--risk",
  "low",
];
const surface = [...baseOffers, "--surface-rule", "stacked"];
const ui = [...baseOffers, "--ui", "--prefer-family"];
const withComplexity = (complexity: string, risk: string) => [
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--complexity",
  complexity,
  "--risk",
  risk,
  "--surface-rule",
  "stacked",
];

const exhaustedClaude = [
  "providers:",
  "  - id: claude",
  "    status: exhausted",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");
const exhaustedCodex = [
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: exhausted",
  "",
].join("\n");

await compare(
  [
    {
      name: "skipped implementer offer when one provider is exhausted",
      args: surface,
      assets: exhaustedClaude,
    },
    {
      name: "skipped implementer offer when one provider is avoid",
      args: surface,
      assets: assets(pool("claude", "policy: avoid"), pool("codex")),
    },
    {
      name: "skipped implementer offer with unrated model in available list",
      args: [
        "--available",
        "claude:claude-opus-5-5,codex:not-in-catalog",
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--surface-rule",
        "stacked",
      ],
      assets: plain,
    },
    {
      name: "explicit --role implementer with stacked surface",
      args: [...surface, "--role", "implementer"],
      assets: plain,
    },
    {
      name: "explicit --role implementer with UI family preference",
      args: [...ui, "anthropic", "--role", "implementer"],
      assets: plain,
    },
    {
      name: "hard medium complexity and risk with stacked surface",
      args: withComplexity("hard", "medium"),
      assets: plain,
    },
    {
      name: "frontier high complexity and risk with stacked surface",
      args: withComplexity("frontier", "high"),
      assets: plain,
    },
    {
      name: "trivial low complexity and risk with stacked surface",
      args: withComplexity("trivial", "low"),
      assets: plain,
    },
    {
      name: "hard medium with explicit role and exhausted offer",
      args: [...withComplexity("hard", "medium"), "--role", "implementer"],
      assets: exhaustedClaude,
    },
  ],
  [
    {
      name: "skipped offer with unmet UI family preference stays deferred",
      args: [...ui, "openai"],
      assets: exhaustedCodex,
      reason: "skipped implementer offers",
    },
    {
      name: "explicit non-implementer role stays deferred",
      args: [...surface, "--role", "reviewer"],
      assets: plain,
      reason: "explicit role needs Python",
    },
  ],
);
