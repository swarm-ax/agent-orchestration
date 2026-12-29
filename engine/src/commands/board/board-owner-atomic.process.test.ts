import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoard } from "./entry.ts";
import { plan, row } from "./owner-harness.process.test.ts";

// A `board --mine` that ranks a qualified ref defers before any write.
for (const mode of [0o444, 0])
  void test(`board --mine writes nothing over a delivery lock of mode ${mode.toString(8)}`, () => {
    const box = mkdtempSync(join(tmpdir(), "board-atomic-"));
    try {
      const pdir = join(box, "plans");
      mkdirSync(pdir);
      const rows = [row("a1", "pending", "acme/widgets#12", "yes: pick")];
      writeFileSync(join(pdir, "a.md"), plan(rows, "Owner thread: owner-1"));
      writeFileSync(join(pdir, ".board-nudges.json.lock"), "");
      chmodSync(join(pdir, ".board-nudges.json.lock"), mode);
      // Any file created or removed in the folder moves its time from this one.
      utimesSync(pdir, 1000, 1000);
      const before = readdirSync(pdir).sort();
      const env = { PATH: process.env.PATH ?? "", HOME: box, LANG: "C.UTF-8" };
      const got = runBoard(["--mine", "owner-1", "--now", "2026-03-04T05:06:07+00:00"], {
        cwd: box,
        assetsPath: join(box, "assets.yaml"),
        home: box,
        env,
      });
      assert.equal(got.status, "defer", JSON.stringify(got));
      assert.deepEqual(readdirSync(pdir).sort(), before);
      assert.equal(statSync(pdir).mtimeMs, 1_000_000);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
