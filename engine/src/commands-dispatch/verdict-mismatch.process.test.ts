import { pythonRegex } from "../parity/regex.ts";
import { assets, flags, lines, receipt, runCases } from "./verdict-harness.process.test.ts";

await runCases([
  {
    name: "higher effort in a selection records a settings hold",
    args: flags({ "--effort": "xhigh" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(effort\)`),
  },
  {
    name: "implementer settings hold matches the oracle's ledger and side files",
    args: flags({ "--effort": "xhigh" }),
    ledger: lines(receipt({ role: "implementer" })),
    strictState: true,
    oracleOnlyCache: "selection",
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(effort\)`),
  },
  {
    name: "different provider is attributed to the requested pool",
    args: flags({ "--provider": "codex", "--effort": "low", "--service-tier": null }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(provider, effort\)`),
  },
  {
    name: "direct local ref with a higher effort and no observed tier",
    args: flags({
      "--ref": "plain-7",
      "--selection": null,
      "--expected": "claude:claude-opus-5-5@medium",
      "--worker-run": null,
      "--service-tier": null,
    }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(effort\)`),
  },
  {
    name: "missing harness remains null in the hold inputs",
    args: flags({ "--effort": "xhigh" }),
    env: { T3CODE_THREAD_ID: "" },
    oracleExitCode: 3,
  },
  {
    name: "different model in a direct check records a settings hold",
    args: flags({
      "--selection": null,
      "--expected": "claude:claude-opus-5-5@high",
      "--model": "claude-sonnet-4-6",
    }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(model\)`),
  },
  {
    name: "avoided model records a policy hold",
    args: flags({ "--assets": "../home/assets.yaml" }),
    files: {
      "assets.yaml": assets.replace(
        "  pay_per_use:",
        "  models:\n    avoid: [claude-opus-5-5]\n  pay_per_use:",
      ),
    },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(model_policy\)`),
  },
  {
    name: "emergency effort records a spend hold",
    args: flags({ "--effort": "max" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(effort, approved_emergency\)`),
  },
  {
    name: "metered pool records a spend hold",
    files: { "assets.yaml": assets + "    pay_per_use: true\n" },
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(pay_per_use\)`),
  },
  {
    name: "fast observation records a spend hold",
    args: flags({ "--service-tier": "priority" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(service_tier, approved_fast\)`),
  },
  {
    name: "expected fast tier requires approval even at a lower observed tier",
    ledger: lines(receipt({ service_tier: "fast" })),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`dispatch-check: mismatch \(approved_fast\)`),
  },
  {
    name: "lower effort alone records the effort edit",
    args: flags({ "--effort": "low", "--assets": "../home/assets.yaml" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`then rerun select`),
  },
  {
    name: "resumed mismatch records the reconfiguration",
    args: [...flags({ "--effort": "xhigh" }), "--resumed"],
    oracleExitCode: 3,
    oracleOutput: pythonRegex(String.raw`reconfigure the same thread`),
  },
  {
    name: "an already held gate is resolved",
    before: flags({ "--effort": "xhigh" }),
    args: flags(),
    oracleExitCode: 0,
  },
]);
