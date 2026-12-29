import { close, pick } from "./builders.process.test.ts";
import { c, d, fin, runCases, rx, type Case } from "./harness.process.test.ts";

const rubric = "size=1,uncertainty=0,deps=2,consequences=1,verification=0,coordination=2";
const cases: Case[] = [
  c(
    "orchestrator handback is recorded",
    [fin({ role: "orchestrator" }, "--ref", "item-1", "--handback")],
    { has: rx`"outcome":"ok","findings":null,"handback":true` },
  ),
  d("handback requires an orchestrator", [fin({}, "--ref", "item-1", "--handback")]),
  d("handback requires a reference", [fin({ role: "orchestrator" }, "--handback")]),
  d(
    "handback leaves an unsafe lock sidecar untouched",
    [fin({ role: "orchestrator" }, "--ref", "item-1", "--handback")],
    {
      setup: (box) =>
        symlinkSync("nowhere", join(box.home, "ledger.jsonl.write.lock.sqlite-journal")),
    },
  ),
  c("complete can override a rubric", [pick(), close({}, "--rubric", rubric)], {
    has: rx`"rubric":\{"size":1,"uncertainty":0,"deps":2,"consequences":1,"verification":0,"coordination":2\}`,
  }),
  c("complete inherits the ultrafast tier", [pick({}, "--service-tier", "ultrafast"), close()], {
    has: rx`"event":"complete"[^\n]*"service_tier":"ultrafast","quota_multiplier":null`,
  }),
  c(
    "complete overrides ultrafast with default",
    [pick({}, "--service-tier", "ultrafast"), close({}, "--service-tier", "default")],
    {
      has: rx`"event":"complete"[^\n]*"service_tier":"default","quota_multiplier":1`,
    },
  ),
  c(
    "complete overrides default with ultrafast",
    [pick(), close({}, "--service-tier", "ultrafast")],
    {
      has: rx`"event":"complete"[^\n]*"service_tier":"ultrafast","quota_multiplier":null`,
    },
  ),
];
await runCases(cases);
import { symlinkSync } from "node:fs";
import { join } from "node:path";
