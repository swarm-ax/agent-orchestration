import assert from "node:assert/strict";
import test from "node:test";

import { guarded, handled } from "../shared/result.ts";
import { missingItem } from "./item-meta.ts";

const DEFER = { status: "defer", reason: "missing item needs Python" };
const refusal = (sel: string, path: string, home: string, title?: string) =>
  guarded(() => handled(1, [missingItem(sel, path, home, title)]));

// `_item_target`'s refusal of a row the plan does not hold. The differentials in
// item-args.process.test.ts compare it with Python; these pin what they cannot reach: a safe path
// with astral letters, which `_shown` counts by code points and JavaScript by UTF-16 units.
await test("a missing ID names the plan by its path under the home folder", () => {
  assert.equal(
    missingItem("zz", "/h/x/p.md", "/h"),
    "action: no item zz in ~/x/p.md; pass --new to orch.py item to create it",
  );
});

await test("a missing title is a row Python adds, unless the caller refuses it", () => {
  assert.deepEqual(refusal("Brand new", "/h/x/p.md", "/h"), DEFER);
  assert.equal(missingItem("Brand new", "/h/x/p.md", "", "action: x"), "action: x");
});

await test("a safe path with astral letters defers", () => {
  assert.deepEqual(refusal("zz", "/h/\u{1F600}/p.md", "/h"), DEFER);
});

await test("a home folder Python would look up defers", () => {
  assert.deepEqual(refusal("zz", "/h/x/p.md", ""), DEFER);
});
