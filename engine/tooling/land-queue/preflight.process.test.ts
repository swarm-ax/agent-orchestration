import assert from "node:assert/strict";
import { test } from "node:test";

import { job } from "./coordinator-harness.process.test.ts";
import { parseCommand } from "./coordinator.ts";
import { liveFixture } from "./live-harness.process.test.ts";

function results(...flags: string[]) {
  const args = [
    "finalize",
    "--mode=live",
    `--candidate-sha=${"a".repeat(40)}`,
    "--validate=skipped",
    "--typescript-unit=skipped",
    "--typescript=skipped",
    "--native-engine=skipped",
    ...flags,
  ];
  return parseCommand(args, 10, "1", "live").results;
}

const red = "--preflight=failure";
const greenBase = "--preflight-base=success";
const failure = (name = "Check types and lint") =>
  job({ name: "preflight / static", steps: [{ name, conclusion: "failure" }] });

void test("omitted preflight results and explicit skips both leave the heavy suites in control", async (t) => {
  for (const flags of [
    [],
    ["--preflight=skipped", "--preflight-base=skipped"],
    ["--preflight=success"],
  ]) {
    const f = liveFixture(t);
    f.open(1);
    await f.plan(10);
    const suites = results(
      "--validate=success",
      "--typescript-unit=success",
      "--typescript=success",
      "--native-engine=success",
      ...flags,
    );
    assert.match(await f.finalize(10, suites), /^LANDED/u);
  }
});

void test("a failed preflight bisects without blaming the batch, even with heavy suites skipped", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  f.fail(failure());
  assert.match(await f.finalize(10, results(red)), /bisect: probe/u);
  assert.deepEqual(f.labelled(), [1, 2]);
  assert.equal(f.comments.length, 0);
  assert.equal(f.dispatches.length, 2);
});

void test("an exhausted split cannot eject a multi-pull preflight failure", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  f.open(2);
  await f.plan(10);
  f.fail(failure());
  assert.match(await f.finalize(10, results(red), { bisectDepth: 5 }), /BACKOFF/u);
  assert.deepEqual(f.labelled(), [1, 2]);
});

void test("only a green base permits ejection for a singleton static failure", async (t) => {
  const f = liveFixture(t);
  f.open(1);
  await f.plan(10);
  f.fail(failure());
  assert.match(await f.finalize(10, results(red, greenBase)), /functional-defect/u);
  assert.deepEqual(f.labelled(), []);
  assert.equal(f.comments.length, 1);
});

for (const base of ["failure", "skipped", "cancelled", "omitted"]) {
  void test(`a ${base} base backs off without ejecting a singleton`, async (t) => {
    const f = liveFixture(t);
    f.open(1);
    await f.plan(10);
    f.fail(failure());
    const suites = base === "omitted" ? results(red) : results(red, `--preflight-base=${base}`);
    assert.match(await f.finalize(10, suites), /BACKOFF/u);
    assert.deepEqual(f.labelled(), [1]);
    assert.equal(f.comments.length, 0);
    assert.notEqual(f.active().notBeforeMs, undefined);
  });
}

void test("a green base cannot turn setup or infrastructure failures into defects", async (t) => {
  for (const failed of [
    failure("Install dependencies"),
    { ...failure(), annotationsUnavailable: true },
  ]) {
    const f = liveFixture(t);
    f.open(1);
    await f.plan(10);
    f.fail(failed);
    assert.match(await f.finalize(10, results(red, greenBase)), /RETRY/u);
    assert.deepEqual(f.labelled(), [1]);
  }
});
