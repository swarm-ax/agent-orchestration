import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoard } from "./entry.ts";
import { plan, row } from "./owner-harness.process.test.ts";

// `board --mine` writes the version and the delivery records; a deferral must leave neither.
void test("board --mine writes nothing when the delivery lock cannot be taken", () => {
  const box = mkdtempSync(join(tmpdir(), "board-atomic-"));
  try {
    const pdir = join(box, "plans");
    mkdirSync(pdir);
    const rows = [row("a1", "pending", "acme/widgets#12", "yes: pick")];
    writeFileSync(join(pdir, "a.md"), plan(rows, "Owner thread: owner-1"));
    writeFileSync(join(pdir, ".board-nudges.json.lock"), "");
    chmodSync(join(pdir, ".board-nudges.json.lock"), 0);
    const env = { PATH: process.env.PATH ?? "", HOME: box, LANG: "C.UTF-8" };
    const got = runBoard(["--mine", "owner-1", "--now", "2026-03-04T05:06:07+00:00"], {
      cwd: box,
      assetsPath: join(box, "assets.yaml"),
      home: box,
      env,
    });
    assert.equal(got.status, "defer", JSON.stringify(got));
    assert.deepEqual(
      readdirSync(pdir).filter((name) => !name.endsWith(".lock")),
      ["a.md"],
    );
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
