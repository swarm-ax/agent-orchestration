import assert from "node:assert/strict";
import { test } from "node:test";

import { findBlockedStep, type BatchStep } from "./rpc-batch.ts";

const defer = Symbol("defer");
const step = (line: string, mutation = true): BatchStep => {
  const [command, ...argv] = line.split(" ");
  return { action: () => undefined, notify: false, id: 1, mutation, command, argv };
};
const ROW = "log --event friction --ref a --note n --repo r";
const severity = step("severity", false);

/** The place of the step that stops the batch, or -1. */
const stopped = (...steps: BatchStep[]): number =>
  steps.findIndex((item) => item === findBlockedStep(steps, defer));

void test("after a plain friction row only another row or severity may follow", () => {
  const row = step(ROW);
  assert.equal(stopped(row, step(ROW), severity, step(ROW)), -1);
  assert.equal(stopped(step(ROW.replace("--event friction", "--event=friction")), severity), -1);
  const rest = "--now 2026-12-31 --surface s --category c --severity low --issue 3 --unlinked";
  assert.equal(stopped(step(`${ROW} ${rest} --run-id i --component c`), severity), -1);
  for (const line of [
    ROW + " --ledger x",
    ROW + " --ledger=x",
    ROW + " --assets x",
    ROW + " --repo-dir x",
    ROW + " --flag-added-later x",
    ROW + " --repo=",
    ROW + " --repo ",
    ROW + " --event=select",
    ROW.replace(" --repo r", ""),
    ROW.replace("friction", "select"),
    ROW.replace("--event friction ", ""),
    ROW.replace("log", "item"),
  ]) {
    assert.equal(stopped(step(line), severity), 0, line);
    assert.equal(stopped(severity, step(line)), 1, line);
    assert.equal(stopped(row, step(line)), 1, line);
  }
  for (const command of ["history", "backlog", "classify", "plan-check", "policy", "check"])
    assert.equal(stopped(row, step(command, false)), 1, command);
  // A row still counts once `severity` stands between it and the next step.
  for (const next of [step("history", false), step("scope --base b")])
    assert.equal(stopped(row, severity, next), 2, next.command);
});

void test("queries come before the first row, and no other writer joins a batch", () => {
  const queries = [severity, step("policy", false), step("backlog"), step("history", false)];
  assert.equal(stopped(...queries, step(ROW)), -1);
  for (const line of ["item p a --state x", "scope --base b", "check", "tick p"]) {
    assert.equal(stopped(severity, step(line)), 1, line);
    assert.equal(stopped(step(line), severity), 0, line);
  }
  // A reply that is already decided runs nothing.
  assert.equal(stopped(step(ROW), { ...step("item"), action: {} }, severity), -1);
});

void test("a snapshot may only end a batch in which every other step reads", () => {
  const snapshot = step("snapshot p --out x");
  assert.equal(stopped(severity, step("history", false), step("backlog"), snapshot), -1);
  assert.equal(stopped({ ...step("item"), action: {} }, snapshot), -1);
  assert.equal(stopped(severity, snapshot, severity), 1);
  assert.equal(stopped(snapshot, step("snapshot p --out y")), 0);
  assert.equal(stopped(step(ROW), snapshot), 1);
  assert.equal(stopped(step(ROW), severity, snapshot), 2);
  assert.equal(stopped(severity, step("snapshot p --out x --idempotency-key k")), 1);
  assert.equal(stopped(severity, { ...snapshot, action: () => defer }), 1);
});

void test("a step with a key stops the batch, also when its reply is already decided", () => {
  for (const key of ["--idempotency-key k", "--idempotency-key=k", "--idempotency-key"]) {
    assert.equal(stopped(step(`${ROW} ${key}`), severity), 0, key);
    assert.equal(stopped(severity, { ...step(`${ROW} ${key}`), action: {} }), 1, key);
  }
});

void test("a step that defers stops the batch before a later one is judged", () => {
  let runs = 0;
  const counts: BatchStep = {
    ...severity,
    action: () => {
      runs++;
    },
  };
  const deferred = { ...severity, action: defer };
  const defers = { ...severity, action: () => defer };
  assert.equal(findBlockedStep([severity, deferred, counts], defer), deferred);
  assert.equal(findBlockedStep([defers, counts], defer), defers);
  assert.equal(runs, 0);
  // The real run reports a failure of the handler itself.
  const fails = {
    ...severity,
    action: () => {
      throw new Error("handler");
    },
  };
  assert.equal(findBlockedStep([fails, counts], defer), undefined);
  assert.equal(runs, 1);
});
