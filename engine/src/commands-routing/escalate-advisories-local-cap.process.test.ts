// Local label `pr-41` advisories (mixed/cap history matrix).
import { localHistoryCases } from "./escalate-advisories.fixture.ts";
import { runCases } from "./escalate-harness.process.test.ts";

runCases(
  localHistoryCases([
    ["nf", "same"],
    ["fn", "distinct"],
    ["if", "distinct"],
    ["fi", "distinct"],
    ["fnnn", "distinct"],
    ["nnnf", "same"],
    ["innnf", "distinct"],
  ]),
);
