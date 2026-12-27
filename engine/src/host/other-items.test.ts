import assert from "node:assert/strict";
import test from "node:test";

import { otherItems } from "./other-items.ts";

await test("select passes plain foreign work without a cap advisory", () => {
  const repo = "orchard";
  const elsewhere = otherItems({
    repo,
    number: "42",
    alias: (name) => name,
    where: { cwd: "/", env: {} },
    evidence: { declaredNames: () => [], hasObject: () => false },
  });
  const row = { repo: "grove", ref: "#42", event: "complete" };
  assert.equal(elsewhere(row, true), false);
  assert.equal(elsewhere(row), true);
  assert.equal(elsewhere({ ...row, linked_issues: ["#42"] }, true), true);
  assert.equal(elsewhere({ ...row, event: "future-event" }, true), true);
  assert.equal(elsewhere({ ...row, event: "review-round" }, true), true);
});
