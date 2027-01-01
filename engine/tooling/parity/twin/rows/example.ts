// From the repository root:
// pnpm -C engine exec node tooling/parity/twin/cases.ts --rows tooling/parity/twin/rows/example.ts --base origin/main
// Pin clocks and keys in writing cases so their ledger bytes can be compared.
import type { TwinCase } from "../case-runner.ts";

export const cases = [
  {
    name: "history-empty",
    argv: ["history", "--usage"],
    expected: "answer",
    files: {
      "home/.config/agent-orchestration/assets.yaml":
        "version: 1\nupdated: 2026-01-01T00:00:00+00:00\npreferences: {}\nproviders: []\n",
      "home/.config/agent-orchestration/ledger.jsonl": "",
    },
  },
] satisfies readonly TwinCase[];
