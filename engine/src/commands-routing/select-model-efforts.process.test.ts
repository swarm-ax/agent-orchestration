// Differential parity of `select` (and refusal host checks) on pools with `model_efforts`.
import { assets, compare, pool, type Case } from "./select-sandbox.process.test.ts";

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
const ladder = (coordination: string, pairs = offers): string[] => [
  "--available",
  pairs,
  "--role",
  "orchestrator",
  "--coordination",
  coordination,
];
const refusal = (name: string, extra: string, reason?: string): Case => ({
  name: `select refusal: ${name}`,
  args: ["--available", " , "],
  assets: assets(pool("codex", extra)),
  ...(reason === undefined ? {} : { reason }),
});

const handled: Case[] = [
  {
    name: "implementer canonical id override",
    args: work("standard", "low"),
    assets: assets(
      pool("claude", "model_efforts: {claude-opus-5-5: [low], claude-sonnet-5-5: [low, medium]}"),
      pool("codex", "model_efforts: {gpt-6-2-sol: [high]}"),
    ),
  },
  {
    name: "implementer alias override",
    args: work("hard", "low"),
    assets: assets(
      pool("claude", 'model_efforts: {"Claude Opus 5.5": [low]}'),
      pool("codex", 'model_efforts: {"GPT-6.2 Sol": [low, medium, high]}'),
    ),
  },
  {
    name: "implementer exact canonical id beats alias",
    args: work("hard", "low"),
    assets: assets(
      pool("claude", 'model_efforts: {"Claude Opus 5.5": [high], claude-opus-5-5: [low]}'),
      pool("codex"),
    ),
  },
  {
    name: "implementer model_efforts overrides pool efforts and falls back for others",
    args: work("standard", "low"),
    assets: assets(
      pool("claude", "efforts: [high]", "model_efforts: {claude-opus-5-5: [low]}"),
      "  - id: codex\n    status: exhausted",
    ),
  },
  {
    name: "implementer empty model_efforts map",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {}"), pool("codex")),
  },
  {
    name: "implementer uncataloged model_efforts key is ignored",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {unknown-model: [low]}"), pool("codex")),
  },
  {
    name: "reviewer canonical id and unoffered effort",
    args: work("hard", "low", "--role", "reviewer", "--implementer", "claude-opus-5-5"),
    assets: assets(pool("claude"), pool("codex", "model_efforts: {gpt-6-2-sol: [low, high]}")),
  },
  {
    name: "reviewer alias override",
    args: work("standard", "low", "--implementer", "gpt-6-2-sol"),
    assets: assets(
      pool("claude", 'model_efforts: {"Claude Opus 5.5": [low], "Claude Sonnet 5.5": [low, high]}'),
      pool("codex"),
    ),
  },
  {
    name: "orchestrator ladder with canonical id and alias model_efforts",
    args: ladder("1"),
    assets: assets(
      pool("claude", "model_efforts: {claude-opus-5-5: [low], claude-sonnet-5-5: [low, medium]}"),
      pool("codex", 'model_efforts: {"GPT-6.2 Sol": [high]}'),
    ),
  },
  {
    name: "override blocks only offer from reaching tier",
    args: ["--available", "claude:claude-opus-5-5", "--complexity", "hard", "--risk", "low"],
    assets: assets(pool("claude", "model_efforts: {claude-opus-5-5: [low]}")),
    python: "no tier match: ask the user",
  },
  refusal("valid canonical id model_efforts", "model_efforts: {gpt-6-2-sol: [low, high]}"),
  refusal("valid alias model_efforts", 'model_efforts: {"GPT-6.2 Sol": [medium]}'),
  refusal("empty model_efforts", "model_efforts: {}"),
];

const deferred: Case[] = [
  {
    name: "ranking invalid model_efforts list",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: [low]"), pool("codex")),
    reason: "assets shape",
  },
  {
    name: "ranking invalid model_efforts null",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: null"), pool("codex")),
    reason: "assets shape",
  },
  {
    name: "ranking invalid model_efforts empty effort list",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {claude-opus-5-5: []}"), pool("codex")),
    reason: "assets shape",
  },
  {
    name: "ranking invalid model_efforts unknown effort",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {claude-opus-5-5: [huge]}"), pool("codex")),
    reason: "assets shape",
  },
  {
    name: "ranking invalid model_efforts duplicate effort",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {claude-opus-5-5: [low, low]}"), pool("codex")),
    reason: "assets shape",
  },
  {
    name: "ranking invalid model_efforts uppercase effort",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {claude-opus-5-5: [LOW]}"), pool("codex")),
    reason: "assets shape",
  },
  {
    name: "ranking invalid model_efforts null value",
    args: work("standard", "low"),
    assets: assets(pool("claude", "model_efforts: {claude-opus-5-5: null}"), pool("codex")),
    reason: "assets shape",
  },
  {
    name: "ranking invalid model_efforts blank key",
    args: work("standard", "low"),
    assets: assets(pool("claude", 'model_efforts: {"   ": [low]}'), pool("codex")),
    reason: "assets shape",
  },
  refusal("non-map model_efforts", "model_efforts: [low]", "a provider needs the full check"),
  refusal("null model_efforts", "model_efforts: null", "a provider needs the full check"),
  refusal(
    "empty effort list in model_efforts",
    "model_efforts: {gpt-6-2-sol: []}",
    "a provider needs the full check",
  ),
  refusal(
    "unknown effort in model_efforts",
    "model_efforts: {gpt-6-2-sol: [huge]}",
    "a provider needs the full check",
  ),
  refusal(
    "duplicate effort in model_efforts",
    "model_efforts: {gpt-6-2-sol: [low, low]}",
    "a provider needs the full check",
  ),
  refusal(
    "uppercase effort in model_efforts",
    "model_efforts: {gpt-6-2-sol: [LOW]}",
    "a provider needs the full check",
  ),
  refusal(
    "null effort list in model_efforts",
    "model_efforts: {gpt-6-2-sol: null}",
    "a provider needs the full check",
  ),
  refusal(
    "blank key in model_efforts",
    'model_efforts: {" ": [low]}',
    "a provider needs the full check",
  ),
  refusal(
    "max_concurrent still defers",
    "max_concurrent: 1",
    "a provider cap or manual reset needs Python",
  ),
  refusal(
    "manual_reset still defers",
    "manual_reset: true",
    "a provider cap or manual reset needs Python",
  ),
  refusal(
    "tpm_limit still defers",
    "tpm_limit: 1000",
    "a provider cap or manual reset needs Python",
  ),
];

await compare(handled, deferred);
