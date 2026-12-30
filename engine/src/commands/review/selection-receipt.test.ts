import assert from "node:assert/strict";
import { test } from "node:test";

import type { PyObject } from "../landing/forge/py-json.ts";
import { validBinding } from "./selection-receipt.ts";

void test("executed_model accepts printable Unicode and ASCII spaces only among separators", () => {
  const receipt: PyObject = new Map(
    Object.entries({
      ts: "2026-12-23T11:00:00+00:00",
      repo: "demo",
      ref: "v1",
      role: "reviewer",
      complexity: "hard",
      risk: "high",
      rung: "p:m@high",
      service_tier: "default",
    }),
  );
  const row = new Map(receipt);
  row.set("worker_run", "w-1");
  for (const text of ["模型 é", "👋", "e\u0301", ""]) {
    row.set("executed_model", text);
    assert.equal(validBinding(row, receipt), true, text);
  }
  for (const text of ["m\u00a0n", "m\u200bn", "\u2028", "\n", "\u0000"]) {
    row.set("executed_model", text);
    assert.equal(validBinding(row, receipt), false, text);
  }
});
