import { pick } from "./builders.process.test.ts";
import { c, d, runCases, sel, type Case } from "./harness.process.test.ts";

const cases: Case[] = [
  c("full on an unreferenced select", [sel({}, "--full")]),
  d("full on an unmodelled referenced attempt defers untouched", [pick({}, "--full")]),
  d("full with an unsafe lock defers untouched", [sel({}, "--full")], {
    setup: (box) => symlinkSync("missing", join(box.home, "ledger.jsonl.write.lock.sqlite-wal")),
  }),
];
await runCases(cases);
import { symlinkSync } from "node:fs";
import { join } from "node:path";
