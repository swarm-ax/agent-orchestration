import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoard } from "./entry.ts";
import { plan, row } from "./owner-harness.process.test.ts";

// `board --mine` writes the version and the delivery records; a deferral must create nothing.
const cases = [
  { name: "the delivery lock cannot be taken", closed: ".board-nudges.json.lock" },
  { name: "the version lock cannot be taken", closed: ".skill-versions.json.lock" },
  {
    name: "the version lock cannot be taken beside an invalid delivery state",
    closed: ".skill-versions.json.lock",
    state: '{"days": []}\n',
  },
];

for (const { name, closed, state } of cases)
  void test(`board --mine creates nothing when ${name}`, () => {
    const box = mkdtempSync(join(tmpdir(), "board-atomic-"));
    try {
      const pdir = join(box, "plans");
      mkdirSync(pdir);
      const rows = [row("a1", "pending", "acme/widgets#12", "yes: pick")];
      writeFileSync(join(pdir, "a.md"), plan(rows, "Owner thread: owner-1"));
      writeFileSync(join(pdir, closed), "");
      chmodSync(join(pdir, closed), 0);
      if (state !== undefined) writeFileSync(join(pdir, ".board-nudges.json"), state);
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
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  });
