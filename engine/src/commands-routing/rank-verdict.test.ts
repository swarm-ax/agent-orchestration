import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { REPORT_CONTRACT } from "./rank.ts";

void test("reviewer verdict contract matches Python byte for byte", () => {
  const python = execFileSync(
    "python3",
    [
      "-c",
      [
        "import sys",
        "sys.path.insert(0, '../skills/agent-orchestration/scripts')",
        "import orch, orch_review_report",
        "print(orch_review_report.review_report_contract(orch)[1], end='')",
      ].join("; "),
    ],
    { encoding: "utf8" },
  );
  const expected =
    "VERDICT: clean|findings|regression|design-gap (use findings + regression-vs-base on round 1 or vs base; regression only after a prior fix)";
  assert.equal(python, expected);
  assert.equal(REPORT_CONTRACT[1], python);
});
