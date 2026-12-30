import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoard } from "./entry.ts";
import { plan, row } from "./owner-harness.process.test.ts";

// A `board --mine` that ranks a qualified ref ignores legacy `.lock` files and still answers.
for (const mode of [0o444, 0])
  void test(`board --mine answers with ranking over a legacy delivery lock of mode ${mode.toString(8)}`, () => {
    const box = mkdtempSync(join(tmpdir(), "board-atomic-"));
    try {
      const pdir = join(box, "plans");
      mkdirSync(pdir);
      const rows = [row("a1", "pending", "acme/widgets#12", "yes: pick")];
      writeFileSync(join(pdir, "a.md"), plan(rows, "Owner thread: owner-1"));
      writeFileSync(join(pdir, ".board-nudges.json.lock"), "");
      chmodSync(join(pdir, ".board-nudges.json.lock"), mode);
      const env = { PATH: process.env.PATH ?? "", HOME: box, LANG: "C.UTF-8" };
      const got = runBoard(["--mine", "owner-1", "--now", "2026-03-04T05:06:07+00:00"], {
        cwd: box,
        assetsPath: join(box, "assets.yaml"),
        home: box,
        env,
      });
      assert.equal(got.status, "handled", JSON.stringify(got));
      assert.equal(got.exitCode, 0);
      assert.ok(got.stdout.includes("backlog: #12:"), got.stdout);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
