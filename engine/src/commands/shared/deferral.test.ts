import assert from "node:assert/strict";
import { test } from "node:test";

import { guarded as dispatch, deferKeepingReason } from "../../commands-dispatch/result.ts";
import { guarded as plans } from "../../commands-plans/types.ts";
import { guarded as routing } from "../../commands-routing/types.ts";
import { Defer } from "../review/report-text.ts";
import { guarded as selection } from "../selection/types.ts";
import { deferNow } from "./result.ts";
const stop = () => deferNow("shared");
for (const [name, guard] of [
  ["plans", plans],
  ["dispatch", dispatch],
] as const)
  void test(name + " preserves a shared deferral", () =>
    assert.deepEqual(guard(stop), { status: "defer", reason: "shared" }),
  );
for (const [name, guard] of [
  ["selection", selection],
  ["routing", routing],
] as const)
  void test(name + " preserves a shared deferral", () =>
    assert.deepEqual(guard(stop), { kind: "defer", reason: "shared" }),
  );
void test("dispatch recognises a review deferral", () =>
  assert.deepEqual(
    dispatch(() => deferKeepingReason(new Defer("review"), "fallback")),
    { status: "defer", reason: "review" },
  ));
