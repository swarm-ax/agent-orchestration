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

void test("escalation uses the actual scalar, including mixed digits and quoted values", () => {
  for (const value of ["5.0", "-0.0", '"５"', "٣.٠"]) assert.equal(threshold(block(value)), 3);
  for (const value of ["５", "٥"]) assert.equal(threshold(block(value)), 5);
  assert.equal(threshold(block("1٣")), 13);
  assert.equal(threshold(block("6 # was 6.0")), 6);
  assert.equal(threshold("preferences:\n  escalation: {findings: # comment\n    5.0}\n"), 3);
  for (const value of ["99999999999999999999", "9".repeat(400)])
    assert.throws(() => threshold(block(value)), Defer, value);
});
