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
const OMITTED_OFFERS = [
  ...INVALID_BASE,
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--run-id",
  "auto",
];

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
    expected: { exit: 2, reason: "invalid arguments for orch select" },
  },
  {
    name: "abbreviated equals harness unknown option defers to argparse",
    argv: ["--ha=codex", ...INVALID_BASE, "--not-a-real-option"],
    expected: { exit: 2, reason: "invalid arguments for orch select" },
  },
  {
    name: "end-of-options prefix invalid choice defers to argparse",
    argv: ["--", ...INVALID_BASE, "--available", "fixture:model", "--risk", "lowest"],
    expected: { exit: 2, reason: "invalid arguments for orch select" },
  },
  {
    name: "end-of-options prefix without offers defers to argparse",
    argv: ["--", ...OMITTED_OFFERS],
    expected: { exit: 1, reason: "flag needs argparse" },
  },
  {
    name: "empty global harness without offers defers to argparse",
    argv: ["--harness=", ...OMITTED_OFFERS],
    expected: { exit: 1, reason: "flag needs argparse" },
  },
  {
    name: "dash-number global harness without offers defers to argparse",
    argv: ["--harness", "-1", ...OMITTED_OFFERS],
    expected: { exit: 1, reason: "flag needs argparse" },
  },
  {
    name: "repeated harness cleared to empty without offers defers to argparse",
    argv: ["--ha=codex", "--harness=", ...OMITTED_OFFERS],
    expected: { exit: 1, reason: "flag needs argparse" },
  },
  {
    name: "prefixed select with absent assets without offers defers to argparse",
    argv: ["--harness", "codex", ...OMITTED_OFFERS, "--assets", "absent.yaml"],
    expected: { exit: 1, reason: "flag needs argparse" },
  },
  {
    name: "short help spelling as global harness value defers to base",
    argv: ["--harness", "-=a b", ...REVIEW_BASE, "--ref", "#7"],
    expected: { exit: 1, reason: "--harness" },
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
