import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";

import { runRetroUpstream } from "./entry.ts";
import {
  build,
  c,
  later,
  NOW,
  register,
  retro,
  rows,
  snapshot,
  seedRetroLock,
  start,
  timed,
  via,
} from "./harness.process.test.ts";

const report = retro("--repo", "owner/demo-app/", ...NOW);
const boundary = rows(start({ ts: "2026-12-21T05:00:00.000001Z" }));
const plain = { "assets.yaml": "providers: []\n" };

await register([
  c("fractional start just inside six hours", report, { ledger: boundary }),
  c("start exactly six hours old", report, {
    ledger: rows(start({ ts: "2026-12-21T05:00:00.000000Z" })),
  }),
  c("naive start and different host zone", report, {
    ledger: rows(start({ ts: "2026-12-21T10:00:00.123" })),
    env: { TZ: "Asia/Tokyo" },
  }),
  c("fractional offset start", report, {
    ledger: rows(start({ ts: "2026-12-21T12:00:00,4567891+02:00" })),
  }),
  c("negative zero offset", report, { ledger: rows(start({ ts: "2026-12-21T10:00:00-00:00" })) }),
  c("repo with Windows separators", retro("--repo", "team\\demo-app", ...NOW), {
    ledger: boundary,
  }),
  c("long identity stays untruncated", retro("--repo", "a".repeat(95), ...NOW), {
    ledger: rows(start({ repo: "a".repeat(95) })),
  }),
  c("upstream launcher with a live ledger", timed(), {
    env: { AO_ENGINE: "node" },
    ledger: rows(start()),
    prepare: seedRetroLock,
  }),
  c("upstream absent ledger and linked lock", via(), {
    home: plain,
    links: { home: { "ledger.jsonl.retro.lock.sqlite": "other" } },
    ...later,
  }),
  c("upstream absent ledger and relevant archive", via(), {
    home: { ...plain, "ledger.jsonl.archive-0000000000000001": boundary },
    ...later,
  }),
  c("unicode path", retro("--repo", "demo-app", "--paths", "å b")),
  c("glued padded path", retro("--repo", "demo-app", "--paths= a ")),
]);

void test("live report uses full identity, prints whole seconds and writes nothing", () => {
  const box = build(c("boundary", report, { ledger: boundary }));
  try {
    const before = snapshot(box.top);
    const result = runRetroUpstream("retro-check", report.slice(1), {
      cwd: box.work,
      assetsPath: box.assets,
      env: box.env,
    });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 0,
      stdout: "action: retro already running (started 2026-12-21T05:00:00+00:00)\n",
      stderr: "",
    });
    assert.deepEqual(snapshot(box.top), before);
  } finally {
    rmSync(box.top, { recursive: true, force: true });
  }
});
