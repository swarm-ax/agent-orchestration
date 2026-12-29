import { close, pick } from "./builders.process.test.ts";
import { c, d, runCases, rx, type Case } from "./harness.process.test.ts";

const cases: Case[] = [
  c(
    "a codex select records its catalog fast multiplier",
    [pick({ provider: "codex" }, "--service-tier", "fast")],
    {
      has: rx`"service_tier":"fast","quota_multiplier":2\.5`,
    },
  ),
  c(
    "a complete inherits fast and its multiplier",
    [pick({ provider: "codex" }, "--service-tier", "fast"), close()],
    {
      has: rx`"event":"complete"[^\n]*"service_tier":"fast","quota_multiplier":2\.5`,
    },
  ),
  c(
    "a complete can override fast with default",
    [pick({ provider: "codex" }, "--service-tier", "fast"), close({}, "--service-tier", "default")],
    {
      has: rx`"event":"complete"[^\n]*"service_tier":"default","quota_multiplier":1`,
    },
  ),
  d("an unmodelled fast provider defers untouched", [
    pick({ provider: "elsewhere" }, "--service-tier", "fast"),
  ]),
  d(
    "an unmodelled catalog multiplier defers untouched",
    [pick({ provider: "codex" }, "--service-tier", "fast")],
    {
      home: { "catalog.local.yaml": "quirks:\n  codex:\n    fast_quota_multiplier: 3\n" },
    },
  ),
  d("a missing ledger directory defers without creating it", [
    pick({ provider: "codex" }, "--service-tier", "fast", "--ledger", "new/ledger.jsonl"),
  ]),
];
await runCases(cases);
