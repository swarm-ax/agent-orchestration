// Plan files the local tick must not read: a symlink out of the plans dir, a FIFO and a device
// (both would block a plain read), and a file over the size cap. mkfifo needs a child process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readPlans } from "./entry.ts";

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "orch-supervision-read-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const planText = (heading: string, rows: readonly string[]): string =>
  [
    "# p",
    "",
    heading,
    "",
    "- Owner thread: o",
    "",
    "| ID | Item | State | Needs owner | Threads |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");

void test("only regular plan files are read: links, FIFOs, devices and oversized files are skipped", () => {
  withDir((root) => {
    const dir = join(root, "plans");
    mkdirSync(dir);
    const outside = join(root, "outside.md");
    writeFileSync(outside, planText("## Current state", ["| a | a | in progress | no | w-1 |"]));
    symlinkSync(outside, join(dir, "escape.md"));
    symlinkSync("/dev/zero", join(dir, "hang.md"));
    assert.equal(spawnSync("mkfifo", [join(dir, "fifo.md")]).status, 0);
    writeFileSync(join(dir, "huge.md"), Buffer.alloc(8 * 1024 * 1024 + 1, "a"));
    const { plans, notes, unparsed } = readPlans(dir, 200, root);
    assert.deepEqual(plans, []);
    assert.deepEqual(unparsed, ["escape", "fifo", "hang", "huge"]);
    const link =
      "not a regular file; keep the plan itself in the plans dir, not a link, FIFO or device";
    assert.deepEqual(notes, [
      `skipped ~/plans/escape.md: ${link}`,
      `skipped ~/plans/fifo.md: ${link}`,
      `skipped ~/plans/hang.md: ${link}`,
      "skipped ~/plans/huge.md: larger than 8388608 bytes; split the plan",
    ]);
  });
});
