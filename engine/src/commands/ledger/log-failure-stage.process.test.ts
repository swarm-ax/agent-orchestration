import { close, pick } from "./builders.process.test.ts";
import { c, fin, runCases, rx } from "./harness.process.test.ts";

const failed = { outcome: "failed" };
await runCases([
  c(
    "a dispatch failure writes its signal immediately after the completion",
    [pick(), close(failed, "--failure-stage", "dispatch")],
    {
      has: rx`"friction_signature":"failure:dispatch:unknown"[^\n]*\n\{"event":"friction","signature":"failure:dispatch:unknown"`,
    },
  ),
  c(
    "a delegate failure carries its class",
    [close(failed, "--failure-stage", "delegate", "--failure-class", "tool")],
    { has: rx`"component":"skill:agent-orchestration","note":"failure:delegate:tool"` },
  ),
  c("a staged failure with a run ID is still refused", [
    close(failed, "--failure-stage", "delegate", "--run-id", "t-1"),
  ]),
  c(
    "a failure without an item uses the source as its friction ref",
    [fin(failed, "--failure-stage=dispatch")],
    { has: rx`"source":"log"[^\n]*"ref":"log"` },
  ),
  c(
    "a pair remains in the same segment when the completion crosses the rotation limit",
    [close(failed, "--failure-stage", "dispatch")],
    { home: { "assets.yaml": "preferences: {ledger: {rotate_bytes: 1}}\n" } },
  ),
]);
