import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { findPauseHold, requireNoPause } from "./pause-check.ts";

await test("unrelated plain refs pass, while possible matches defer", () => {
  const dir = mkdtempSync("/tmp/pause-check-");
  try {
    writeFileSync(
      join(dir, "p.md"),
      [
        "## Current state",
        "| ID | Item | State | PR / issue | Needs owner |",
        "| --- | --- | --- | --- | --- |",
        "| A | Work | pending | task-alpha | |",
        '<!-- orch:paused {"item A":"wait"} -->',
      ].join("\n"),
    );
    assert.doesNotThrow(() => requireNoPause(dir, "task-beta", undefined, "task-beta"));
    assert.throws(() => requireNoPause(dir, "task-alpha", undefined, "task-alpha"), {
      message: "a plan may pause this ref",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a ref-only check stays held when its answer is in doubt", () => {
  const dir = mkdtempSync("/tmp/pause-check-");
  const plan = (header: string, cell: string, records: Record<string, string>): void => {
    writeFileSync(
      join(dir, "p.md"),
      [
        "## Current state",
        `| ${header} | Item | State | PR / issue | Needs owner |`,
        "| --- | --- | --- | --- | --- |",
        `| A | Work | pending | ${cell} | |`,
        `<!-- orch:paused ${JSON.stringify(records)} -->`,
      ].join("\n"),
    );
  };
  const check = (): void =>
    requireNoPause(dir, "task-beta", undefined, "task-beta", undefined, undefined, true);
  const held = { message: "a plan may pause this ref" };
  try {
    plan("ID", "task-beta", { "item Z": "wait" });
    assert.doesNotThrow(check);
    // A cell or a record key that Python could strip or split another way.
    plan("ID", "task-beta\u00a0later", { "item A": "wait" });
    assert.throws(check, held);
    plan("ID", "task-beta", { "ref task-beta\u0085": "wait" });
    assert.throws(check, held);
    // No ID column: Python mints the IDs.
    plan("Code", "task-beta", { "item Z": "wait" });
    assert.throws(check, held);
    // A bare number can be the row's repository's.
    plan("ID", "task-beta o/r#7", { "ref #7": "wait" });
    assert.throws(check, held);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("findPauseHold evaluates paused numeric refs without deferring", () => {
  const dir = mkdtempSync("/tmp/pause-check-exact-");
  const writePlan = (record: string): void => {
    writeFileSync(
      join(dir, "harvest.md"),
      [
        "Repo: maintainers/orchard",
        "",
        "## Current state",
        "",
        "### Items",
        "",
        "| ID | Item | State | PR / issue | Needs owner | Updated |",
        "| --- | --- | --- | --- | --- | --- |",
        "| item-8 | Graft | done | #8 | no | 2026-12-01T00:00:00+00:00 |",
        "| item-9 | Water | pending | #9 | no | |",
        "",
        `<!-- orch:paused ${record} -->`,
      ].join("\n"),
    );
  };
  try {
    writePlan('{"item item-9": "waiting"}');
    assert.equal(findPauseHold(dir, "#12", "12"), undefined);
    writePlan('{"plan": "waiting"}');
    assert.equal(findPauseHold(dir, "#12", "12"), undefined);
    writePlan('{"ref #12": "waiting"}');
    assert.equal(
      findPauseHold(dir, "#12", "12"),
      "hold ref harvest/#12 until the owner resumes it",
    );
    writePlan('{"ref maintainers/orchard#12": "waiting"}');
    assert.equal(
      findPauseHold(dir, "#12", "12"),
      "hold ref harvest/maintainers/orchard#12 until the owner resumes it",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("findPauseHold defers when a later plan has a broken pause record", () => {
  const dir = mkdtempSync("/tmp/pause-check-broken-");
  try {
    writeFileSync(
      join(dir, "a.md"),
      [
        "Repo: o/r",
        "## Current state",
        "| ID | Item | State | PR / issue | Needs owner |",
        "| --- | --- | --- | --- | --- |",
        "| 12 | Work | pending | #12 | |",
        '<!-- orch:paused {"plan": "waiting"} -->',
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "b.md"),
      ["## Current state", "<!-- orch:paused {not-json -->"].join("\n"),
    );
    assert.throws(() => findPauseHold(dir, "#12", "12"), {
      message: "invalid pause record",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("findPauseHold orders plans by stem rather than full filename", () => {
  const dir = mkdtempSync("/tmp/pause-check-order-");
  const paused = (item: string): string =>
    [
      "Repo: o/r",
      "## Current state",
      "| ID | Item | State | PR / issue | Needs owner |",
      "| --- | --- | --- | --- | --- |",
      `| ${item} | Work | pending | #12 | |`,
      '<!-- orch:paused {"plan": "waiting"} -->',
    ].join("\n");
  try {
    writeFileSync(join(dir, "a.md"), paused("a-12"));
    writeFileSync(join(dir, "a-b.md"), paused("ab-12"));
    assert.equal(findPauseHold(dir, "#12", "12"), "hold plan a until the owner resumes it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
