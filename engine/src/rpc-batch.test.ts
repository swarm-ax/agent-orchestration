import assert from "node:assert/strict";
import { test } from "node:test";

import { findBlockedBatchStep, type PreflightStep } from "./rpc-batch.ts";

const defer = Symbol("defer");
const step = (line: string, mutation = true): PreflightStep => {
  const [command, ...argv] = line.split(" ");
  return { action: () => undefined, notify: false, id: 1, mutation, command, argv };
};
const ROW = "log --event friction --ref a --note n --repo r";
const severity = step("severity", false);

/** The place of the step that stops the batch, or -1. */
const stopped = (...steps: PreflightStep[]): number =>
  steps.findIndex((item) => item === findBlockedBatchStep(steps, false, defer));

void test("only plain friction rows can have a step after them, and only another row or severity", () => {
  const row = step(ROW);
  assert.equal(stopped(row, step(ROW), severity, step(ROW)), -1);
  assert.equal(stopped(step(ROW.replace("--event friction", "--event=friction")), severity), -1);
  assert.equal(stopped(step(ROW + " --idempotency-key k"), step("severity")), -1);
  for (const line of [
    ROW + " --ledger x",
    ROW + " --ledger=x",
    ROW + " --assets x",
    ROW + " --repo-dir x",
    ROW + " --repo=",
    ROW + " --repo ",
    ROW + " --event=select",
    ROW.replace(" --repo r", ""),
    ROW.replace("friction", "select"),
    ROW.replace("--event friction ", ""),
    ROW.replace("log", "item"),
  ]) {
    assert.equal(stopped(step(line), severity), 0, line);
    assert.equal(stopped(row, step(line)), 1, line);
  }
  for (const command of ["history", "backlog", "classify", "plan-check", "policy", "check"])
    assert.equal(stopped(row, step(command, false)), 1, command);
});

void test("a snapshot can only come last, and item and scope only on their own", () => {
  const snapshot = step("snapshot page.json --out x");
  const queries = [severity, step("policy", false), step("backlog")];
  assert.equal(stopped(...queries, snapshot), -1);
  assert.equal(stopped(...queries, step(ROW)), -1);
  assert.equal(stopped(snapshot, severity), 1);
  assert.equal(stopped(snapshot, step(ROW)), 1);
  assert.equal(stopped(step(ROW), snapshot), 1);
  for (const line of ["item p a --state x", "scope --base b", "check"]) {
    assert.equal(stopped(severity, step(line)), 1, line);
    assert.equal(stopped(step(line), severity), 0, line);
    assert.equal(stopped(step(line)), -1, line);
  }
  // A reply that is already decided runs nothing.
  assert.equal(stopped(step(ROW), { ...step("item"), action: {} }, severity), -1);
});
