import type { TwinCase } from "../case-runner.ts";

const reviewer = ["--role", "reviewer", "--implementer", "claude-opus-5-5"];
const ladder = ["--role", "orchestrator", "--coordination", "0"];
const sibling = "first:claude-sonnet-5-5";
const independent = "second:gpt-6-2-sol";
const both = sibling + "," + independent;

function reserve(name: string, flags: string[], available = both, short = false): TwinCase {
  return {
    name,
    argv: [
      "select",
      ...flags,
      "--available",
      available,
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--now",
      "2026-01-01T02:00:00+00:00",
    ],
    expected: short ? { exit: 1, reason: "a short reset may queue this step" } : "answer",
    git: true,
    files: {
      "home/.config/agent-orchestration/assets.yaml": [
        "version: 1",
        "providers:",
        "  - {id: first, status: ok, policy: preserve}",
        "  - {id: second, status: ok, policy: preserve}",
        '  - {id: spent, status: exhausted, exhausted_until: "2026-01-01T03:30:00+00:00"}',
        "",
      ].join("\n"),
    },
  };
}

export const cases = [
  reserve("sole independent reserve", reviewer, independent),
  reserve("same-family reserve", reviewer, sibling),
  reserve("independent reserve with competition", reviewer),
  reserve(
    "reserve beside a different family's short reset",
    reviewer,
    independent + ",spent:claude-sonnet-5-5",
  ),
  reserve(
    "possible follow-up at the reset boundary",
    reviewer,
    independent + ",spent:gpt-6-1-terra",
    true,
  ),
  reserve("reserve ladder", ladder),
  reserve("reserve at phase boundary", [
    ...ladder,
    "--phase",
    "supervise",
    "--current",
    sibling + "@high",
  ]),
];
