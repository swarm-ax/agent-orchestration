import { symlinkSync } from "node:fs";
import { join } from "node:path";

import { c, checkout, d, runCases, rx, type Case } from "./harness.process.test.ts";

const common = ["--ref", "item-1", "--now", "2026-01-01T00:00:00+00:00"];
const cases: Case[] = [
  c(
    "friction derives a checkout without origin",
    [["log", "--event", "friction", ...common, "--note", "a note"]],
    {
      setup: checkout,
      has: rx`"event":"friction","repo":"work"`,
    },
  ),
  c("revert derives a checkout without origin", [["log", "--event", "revert", ...common]], {
    setup: checkout,
    has: rx`"event":"revert","repo":"work"`,
  }),
  d(
    "an unsupported ref defers without touching a checkout",
    [["log", "--event", "revert", "--ref", "pr#12", "--now", "2026-01-01T00:00:00+00:00"]],
    { setup: checkout },
  ),
  d(
    "an unsafe lock defers without touching a checkout",
    [["log", "--event", "revert", ...common]],
    {
      setup: (box) => {
        checkout(box);
        symlinkSync("missing", join(box.home, "ledger.jsonl.write.lock.sqlite-wal"));
      },
    },
  ),
];
await runCases(cases);
