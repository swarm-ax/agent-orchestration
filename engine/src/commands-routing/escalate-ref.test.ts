import assert from "node:assert/strict";
import test from "node:test";

import { labelledItem } from "./escalate-ref.ts";

type Item = Parameters<typeof labelledItem>[0];

void test("a history item carries its label and the number a claim names", () => {
  const read = (given: Partial<Item>) => {
    const item: Item = {
      ref: "typed",
      repo: "orchard",
      number: undefined,
      identity: {},
      names: () => false,
      elsewhere: () => undefined,
      ...given,
    };
    const { ref, number } = labelledItem(item, "label");
    return { ref, number };
  };
  assert.deepEqual(read({ claimItem: "41" }), { ref: "label", number: "41" });
  assert.deepEqual(read({ claimItem: "fix-41" }), { ref: "label", number: undefined });
  assert.deepEqual(read({ number: "8" }), { ref: "label", number: "8" });
  assert.deepEqual(read({}), { ref: "label", number: undefined });
});
