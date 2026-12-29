// From the repository root:
// pnpm -C engine exec node tooling/parity/twin/cases.ts --rows tooling/parity/twin/rows/np0c4.ts --base origin/main
// Pin clocks and keys in writing cases so their ledger bytes can be compared.
import type { TwinCase } from "../case-runner.ts";

const now = "2026-06-01T12:00:00+00:00";

function assets(daemon: string, runtime = ""): string {
  return [
    "version: 1",
    `updated: ${now}`,
    "preferences:",
    "  daemon:",
    daemon,
    ...(runtime === "" ? [] : ["  runtime:", runtime]),
    "providers:",
    "  - id: claude",
    "    status: ok",
    "  - id: codex",
    "    status: ok",
    "",
  ].join("\n");
}

function selectCase(name: string, yaml: string): TwinCase {
  return {
    name,
    ledgerCache: false,
    expected: "answer",
    argv: [
      "select",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--now",
      now,
    ],
    files: {
      "home/.config/agent-orchestration/assets.yaml": yaml,
    },
  };
}

export const cases = [
  selectCase("durable-on-daemon-off-select", assets("    mode: off\n    durability: on")),
  selectCase("durable-off-daemon-off-select", assets("    mode: off\n    durability: off")),
  selectCase(
    "durable-on-hybrid-engine-select",
    assets("    mode: on\n    durability: on", "    engine: hybrid"),
  ),
  {
    name: "durable-on-hybrid-severity",
    ledgerCache: false,
    expected: "answer",
    argv: ["severity"],
    files: {
      "home/.config/agent-orchestration/assets.yaml": assets(
        "    mode: on\n    durability: on",
        "    engine: hybrid",
      ),
    },
  },
  {
    name: "durable-on-check",
    ledgerCache: false,
    expected: "answer",
    argv: ["check"],
    files: {
      "home/.config/agent-orchestration/assets.yaml": assets("    mode: on\n    durability: on"),
    },
  },
  {
    name: "durable-off-check",
    ledgerCache: false,
    expected: "answer",
    argv: ["check"],
    files: {
      "home/.config/agent-orchestration/assets.yaml": assets("    mode: off\n    durability: off"),
    },
  },
] satisfies readonly TwinCase[];
