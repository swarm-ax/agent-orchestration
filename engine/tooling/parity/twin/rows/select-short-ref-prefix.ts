import type { TwinCase } from "../case-runner.ts";

const REVIEW_BASE = [
  "select",
  "--role",
  "reviewer",
  "--implementer",
  "fixture:model",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "fixture:model",
];

const INVALID_BASE = ["select", "--implementer", "fixture:model", "--ref", "#7"];

export const cases = [
  {
    name: "prefixed select invalid choice defers to argparse",
    argv: [
      "--harness",
      "codex",
      ...INVALID_BASE,
      "--available",
      "fixture:model",
      "--risk",
      "lowest",
    ],
    expected: { exit: 1, reason: "flag needs argparse" },
  },
  {
    name: "abbreviated equals harness unknown option defers to argparse",
    argv: ["--ha=codex", ...INVALID_BASE, "--not-a-real-option"],
    expected: { exit: 1, reason: "flag needs argparse" },
  },
  {
    name: "end-of-options prefix invalid choice defers to argparse",
    argv: ["--", ...INVALID_BASE, "--available", "fixture:model", "--risk", "lowest"],
    expected: { exit: 1, reason: "flag needs argparse" },
  },
  {
    name: "missing global harness value matches Python usage error",
    argv: ["--harness", "--role", ...INVALID_BASE],
    expected: "answer",
  },
  {
    name: "prefixed select full ref keeps base deferral",
    git: true,
    argv: ["--harness", "codex", ...REVIEW_BASE, "--ref", "github.com/example/fixture#7"],
    expected: { exit: 1, reason: "--harness" },
  },
] satisfies TwinCase[];
