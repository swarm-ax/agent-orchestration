import { pick } from "./builders.process.test.ts";
import { c, d, runCases, rx, sel, type Case } from "./harness.process.test.ts";

const catalog = "models:\n  - id: alpha-1\n    aliases: [alpha]\n";

const cases: Case[] = [
  c("full on an unreferenced select", [sel({}, "--full")]),
  c("catalog is ignored when no catalog is needed", [sel({}, "--catalog", "missing.yaml")]),
  c(
    "a requested rung resolves against the given catalog",
    [pick({}, "--catalog", "catalog.yaml", "--requested", "codex:alpha@high")],
    {
      work: { "catalog.yaml": catalog },
      has: rx`"requested":"codex:alpha-1@high"`,
    },
  ),
  c(
    "fast pricing uses the given catalog",
    [pick({ provider: "codex" }, "--service-tier", "fast", "--catalog", "catalog.yaml")],
    {
      work: { "catalog.yaml": `${catalog}quirks:\n  codex: {fast_quota_multiplier: 2.5}\n` },
      has: rx`"service_tier":"fast","quota_multiplier":2\.5`,
    },
  ),
  d("missing custom catalog for a rung defers untouched", [
    pick({}, "--catalog", "missing.yaml", "--requested", "codex:alpha@high"),
  ]),
  d(
    "an unreadable catalog defers untouched",
    [pick({}, "--catalog", "catalog.yaml", "--requested", "codex:alpha@high")],
    {
      setup: (box) => symlinkSync("missing", join(box.work, "catalog.yaml")),
    },
  ),
  d("full on an unmodelled referenced attempt defers untouched", [pick({}, "--full")]),
  d("full with an unsafe lock defers untouched", [sel({}, "--full")], {
    setup: (box) => symlinkSync("missing", join(box.home, "ledger.jsonl.write.lock.sqlite-wal")),
  }),
];
await runCases(cases);
import { symlinkSync } from "node:fs";
import { join } from "node:path";
