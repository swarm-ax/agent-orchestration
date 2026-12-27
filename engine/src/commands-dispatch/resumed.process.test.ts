import { flags, runCases } from "./verdict-harness.process.test.ts";

const noSettings = {
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--service-tier": null,
};

await runCases([
  { name: "resumed matching settings", args: [...flags(), "--resumed"] },
  {
    name: "resumed unverified t3 advisory",
    args: [...flags({ ...noSettings, "--harness": "t3" }), "--resumed"],
  },
  {
    name: "resumed observed file",
    args: [
      ...flags({ ...noSettings, "--harness": "t3", "--worker-run": null }),
      "--observed",
      "../home/seen.json",
      "--resumed",
    ],
    files: {
      "seen.json": JSON.stringify({
        childRunId: "run-1",
        providerInstanceId: "claude",
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "high" }],
      }),
    },
  },
  {
    name: "resumed provider mismatch",
    args: [...flags({ "--provider": "codex" }), "--resumed"],
    defers: true,
    refused: true,
  },
  {
    name: "resumed model mismatch",
    args: [...flags({ "--model": "gpt-6-2-sol" }), "--resumed"],
    defers: true,
    refused: true,
  },
  {
    name: "resumed effort mismatch",
    args: [...flags({ "--effort": "low" }), "--resumed"],
    defers: true,
    refused: true,
  },
]);
