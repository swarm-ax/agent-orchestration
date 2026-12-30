import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runBoard } from "./entry.ts";
import { plan, row } from "./owner-harness.process.test.ts";

// An input the ranking depends on that changes once the plans are being read leaves `board` to
// Python. Each file is published at the second open of the plan: the ranking's own read.
const published = [
  {
    file: ".forge-states.json",
    text: "{}\n",
    reason: "forge cache changed while the board was read",
  },
  {
    file: "assets.yaml",
    text: "providers: []\npreferences: {backlog: {auto_signal_threshold: 9}}\n",
    reason: "assets changed while the board was read",
  },
  {
    file: ".agents/orchestration.md",
    text: "# Policy\n\n- Priority: {enabled: true}\n",
    reason: "repository policy overrides Priority options",
  },
];
const friction = ["r1", "r2", "r3"]
  .map((ref) =>
    JSON.stringify({
      event: "friction",
      ts: "2026-03-04T01:00:00+00:00",
      repo: "widgets",
      signature: "gate:slow:check",
      ref,
    }),
  )
  .join("\n");

for (const { file, text, reason } of published)
  void test(`board defers when ${file} appears or changes between its reads`, (t) => {
    const box = fs.mkdtempSync(join(tmpdir(), "board-raced-"));
    const open = fs.openSync;
    try {
      fs.mkdirSync(join(box, "plans"));
      fs.mkdirSync(join(box, ".agents"));
      fs.writeFileSync(join(box, "plans/a.md"), plan([row("a1", "running", "#1")]));
      fs.writeFileSync(join(box, "ledger.jsonl"), friction + "\n");
      fs.writeFileSync(join(box, "assets.yaml"), "providers: []\n");
      let opens = 0;
      t.mock.method(fs, "openSync", (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(path).endsWith("a.md") && ++opens === 2) fs.writeFileSync(join(box, file), text);
        return open(path, flags, mode);
      });
      syncBuiltinESMExports();
      const env = { PATH: process.env.PATH ?? "", HOME: box, LANG: "C.UTF-8" };
      const got = runBoard(["--now", "2026-03-04T05:06:07+00:00"], {
        cwd: box,
        assetsPath: join(box, "assets.yaml"),
        home: box,
        env,
      });
      assert.ok(opens >= 2, "the plan was not read twice");
      assert.deepEqual(got, { status: "defer", reason });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      fs.rmSync(box, { recursive: true, force: true });
    }
  });
