// The escalation threshold `_finish_recording` reads (`_escalation_prefs(assets)["findings"]`): the
// assets parser reads `5` and `5.0` alike, so a decimal spelling, digits outside ASCII and an int past
// 2**53 defer, where Python reads a float, an int and an exact int.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import { escalationThreshold } from "./entry.ts";
import { Defer } from "./report-text.ts";

const threshold = (text: string): number => {
  const load = parseAssets(text, "a.yaml");
  assert.ok(load.ok);
  return escalationThreshold({ map: load.assets, text });
};
const block = (value: string) => `preferences:\n  escalation:\n    findings: ${value}\n`;

void test("escalation threshold: an int of at least 1, else 3", () => {
  assert.equal(threshold(""), 3);
  assert.equal(threshold(block("5")), 5);
  assert.equal(threshold(block("05")), 5);
  assert.equal(threshold(block("1")), 1);
  assert.equal(threshold(block("0")), 3);
  assert.equal(threshold(block("-2")), 3);
  assert.equal(threshold(block("2.5")), 3);
  assert.equal(threshold(block('"4"')), 3);
  assert.equal(threshold(block("true")), 3);
  assert.equal(threshold(block("[4]")), 3);
  assert.equal(threshold("preferences:\n  escalation: {findings: 2, max: 1}\n"), 2);
});

void test("escalation threshold: another key's decimal does not defer an int", () => {
  const text = "preferences:\n  orchestrator:\n    unflagged_findings: 2.0\n";
  assert.equal(threshold(text + "  escalation:\n    findings: 6\n"), 6);
});

void test("escalation threshold: spellings Python reads otherwise defer", () => {
  const huge = ["99999999999999999999", "9".repeat(400)];
  for (const value of ["5.0", "-0.0", "\uff15", "\u0665", "1\u0663", ...huge])
    assert.throws(() => threshold(block(value)), Defer, value);
  assert.throws(() => threshold("preferences:\n  escalation: {findings: 3.0}\n"), Defer);
  assert.throws(() => threshold("preferences:\n  escalation: {'findings': 3.00}\n"), Defer);
  // A comment between the key and the value hid the decimal from the old check (#1632 r1 F1).
  assert.throws(
    () => threshold("preferences:\n  escalation: {findings: # comment\n    5.0}\n"),
    Defer,
  );
  // Closed world: the same value spelled as a decimal anywhere, a comment included, defers.
  assert.throws(() => threshold(block("6 # was 6.0")), Defer);
});
