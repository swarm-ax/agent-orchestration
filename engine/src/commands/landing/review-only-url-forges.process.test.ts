// Ledger URLs of other forges, and the subject's own URL (#617 C1-B4).
import assert from "node:assert/strict";
import { test } from "node:test";

import { runPy } from "./node-compositor-fixture.test.ts";
import {
  defers,
  ledger,
  other,
  paths,
  setup,
  ELSEWHERE,
  staysNative,
} from "./review-only-fixture.test.ts";

staysNative(ELSEWHERE.slice(0, 2));

void test("another repository's row carrying the subject's own URL defers", (t) => {
  const fx = setup(t);
  for (const { flags } of paths(fx))
    for (const route of ["pull/17", "pull/17/files", "issues/17"])
      for (const event of ["implementation", "dispatch-check"]) {
        const row = other(`https://github.com/org/demo/${route}`, "swarmready", { event });
        const py = ledger(fx, "py.jsonl", [row, fx.clean]);
        assert.equal(runPy([...fx.args, ...flags, "--ledger", py], fx.repo, fx.env).exitCode, 3);
        // With `--target`, the legacy owner check reads implementation rows before this filter.
        const owner = route === "issues/17" ? "legacy URL identity" : "legacy project identity";
        const early = flags.length > 0 && event === "implementation";
        defers(fx, row, early ? owner : "unverified ref identity", flags);
      }
});
