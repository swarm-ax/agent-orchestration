import { execFileSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";

import { close, pick } from "./builders.process.test.ts";
import { c, d, fin, runCases, rx, sel, type Case } from "./harness.process.test.ts";

const catalog = "models:\n  - id: alpha-1\n    aliases: [alpha]\n";

const cases: Case[] = [
  c("full on an unreferenced select", [sel({}, "--full")]),
  c("select and complete ignore a URL in --note as Python does", [
    sel({}, "--note", "see https://example.test/jobs/2"),
    fin({}, "--note=https://example.test/jobs/2"),
  ]),
  d("a URL in --model still defers without writing", [
    sel({}, "--model=https://example.test/model"),
  ]),
  c("full on a referenced select", [pick({}, "--full")]),
  c("full reports inherited fields on a complete", [pick(), close({}, "--full")]),
  c("full reports a copied rubric", [
    pick(
      {},
      "--rubric",
      "size=1,uncertainty=0,deps=2,consequences=1,verification=0,coordination=2",
    ),
    close({}, "--full"),
  ]),
  c("full on a complete without a select", [close({}, "--full")]),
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
  d("full on an unmodelled friction defers untouched", [
    ["log", "--event", "friction", "--ref", "item", "--note", "n", "--full"],
  ]),
  d("full with an unverified forge ref defers untouched", [sel({}, "--ref", "o/r#12", "--full")]),
  d("full with an unsafe lock defers untouched", [sel({}, "--full")], {
    setup: (box) => symlinkSync("missing", join(box.home, "ledger.jsonl.write.lock.sqlite-wal")),
  }),
  d("full defers when the ledger is in the enclosing checkout", [sel({}, "--full")], {
    setup: (box) =>
      execFileSync("git", ["init", "-q", box.base], {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: box.home,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      }),
  }),
];
await runCases(cases);
