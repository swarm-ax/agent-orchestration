import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { account, CLAUDE, claudeFixture, NOW } from "./probe-claude-live-fixture.process.test.ts";

for (const cache of ["0", "1"]) {
  void test(
    "public probe retains exhaustion when the second account moves, ledger cache " + cache,
    (t) => {
      const f = claudeFixture(
        t,
        CLAUDE +
          `  - id: second
    probe: {kind: claude, config_dir: other}
  - id: spare
    status: exhausted
    exhausted_until: ${NOW}
preferences:
  approved_fast: [{target: spare, until: ${NOW}}]
followups:
  - {kind: review, ref: spare, needs: any}
`,
      );
      account(f.accountDir);
      account(join(f.cwd, "other"));
      f.reply({ percent: 100 });
      fs.appendFileSync(
        f.curl,
        `
fs.copyFileSync(reply.assets, "at-request");
fs.renameSync("other","moved");
fs.symlinkSync("moved","other");
`,
      );
      const out = f.probe(f.argv, { ...f.env, AO_LEDGER_CACHE: cache });
      assert.equal(out.exitCode, 1, out.stdout + out.stderr);
      assert.ok(out.stdout.includes("inspect"), out.stdout);
      assert.equal(out.stderr, "");
      assert.equal(f.attempts().length, 1);
      const before = fs.readFileSync(join(f.cwd, "at-request"), "utf8");
      assert.ok(before.includes("approved_fast: []"));
      assert.ok(before.includes("id: spare\n    status: ok"));
      const after = fs.readFileSync(f.assets, "utf8");
      assert.ok(after.includes("status: exhausted"));
      assert.ok(after.includes("used_percent: 100"));
      assert.ok(!after.includes("seen_at:"));
      assert.ok(!fs.existsSync(f.ledger));
    },
  );
}
