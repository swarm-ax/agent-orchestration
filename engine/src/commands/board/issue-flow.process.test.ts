import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defers, micros, python } from "./issue-flow-fixture.process.test.ts";
import { boardLines } from "./issue-flow.ts";

const NOW = "2026-03-10T12:00:00+00:00";

const summary = (streak: number, priorities: object = {}, totals: object = { opened: 2 }) => ({
  totals,
  priorities,
  streak,
});
const entry = (extra: object = {}) => ({
  ts: "2026-03-10T11:59:00Z",
  days: 14,
  summary: summary(0),
  ...extra,
});

const base = { records: [], forgeRepo: "o/r", ttl: 1800, growth: 3, now: NOW };
type Value = typeof base & { assets: string; reconcile?: boolean; forgeAdapter?: string };
const run = (value: Value) =>
  boardLines({
    ...value,
    defaultRepo: null,
    records: [],
    now: micros(value.now),
    assetsPath: value.assets,
    reconcile: value.reconcile ?? false,
    forgeCacheTtlSeconds: value.ttl,
    issueGrowthDays: value.growth,
  });
const flows = (value: unknown) =>
  JSON.stringify({ _board_issue_flow: { "github.com/o/r": value } });

void test("board lines match Python over the forge cache and never write", () => {
  const box = mkdtempSync(join(tmpdir(), "issue-flow-"));
  const assets = join(box, "assets.yaml");
  const cache = join(box, ".forge-states.json");
  const full = summary(
    3,
    { P2: { open: 1 }, P0: { closed: 2, opened: 1 } },
    { opened: 1, closed: 3, open: 4 },
  );
  const stored: [string | null, object?][] = [
    [null],
    ["{"],
    ["[]"],
    ["\ufeff{}"],
    [flows(5)],
    [flows(entry())],
    [flows(entry({ summary: full }))],
    [flows(entry({ summary: summary(3, { "🟢": {}, Ｐ: {}, PÉ: {}, P0: {} }) }))],
    [flows(entry({ summary: summary(2, {}, {}) }))],
    [flows(entry({ summary: summary(4) })), { growth: 0 }],
    [flows(entry({ days: 6 }))],
    [flows(entry({ days: 7 })), { growth: 8 }],
    [flows(entry()).replace('"days":14', '"days":14.0')],
    [flows(entry({ days: true }))],
    [flows(entry({ summary: [] }))],
    [flows(entry({ ts: "2026-03-10T11:30:00Z" }))],
    [flows(entry({ ts: "2026-03-10T11:30:00.000001Z" }))],
    [flows(entry({ ts: NOW })), { ttl: 0 }],
    [flows(entry({ ts: "2026-03-10T12:00:01Z" }))],
    [flows(entry({ ts: "2026-03-10T11:59:00" }))],
    [flows({ failed: true, adapter: null, ts: "2026-03-10T11:59:01Z" }), { reconcile: true }],
    [
      flows({ failed: true, adapter: "x", ts: "2026-03-10T11:59:01Z" }),
      { reconcile: true, forgeAdapter: "x" },
    ],
    [flows(entry()), { reconcile: true }],
    [flows(entry()), { forgeRepo: "gitlab.com/a/b" }],
  ];
  try {
    for (const [text, extra] of stored) {
      if (text === null) rmSync(cache, { force: true });
      else writeFileSync(cache, text);
      const value: Value = { ...base, ...extra, assets };
      const [expected] = python([["board", value]]) as [[string[], string[]]];
      const { lines, actions } = run(value);
      assert.deepEqual([lines, actions], expected, `${String(text)} ${JSON.stringify(extra)}`);
    }
    const deferred: [string, object?][] = [
      [flows({}), { reconcile: true }],
      [flows({ failed: true, adapter: null, ts: "2026-03-10T11:58:00Z" }), { reconcile: true }],
      [flows({ failed: true, adapter: "x", ts: NOW }), { reconcile: true }],
      [flows(entry({ summary: { totals: { opened: 1.5 }, priorities: {}, streak: 0 } }))],
      [flows(entry({ summary: {} }))],
    ];
    for (const [text, extra] of deferred) {
      writeFileSync(cache, text);
      defers(() => run({ ...base, ...extra, assets }));
      assert.equal(readFileSync(cache, "utf8"), text);
      assert.deepEqual(readdirSync(box), [".forge-states.json"]);
    }
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});

void test("the cache is the one beside the file os.path.realpath finds", () => {
  const box = mkdtempSync(join(tmpdir(), "issue-flow-link-"));
  const open = (total: number) => flows(entry({ summary: summary(0, {}, { open: total }) }));
  try {
    mkdirSync(join(box, "target/child"), { recursive: true });
    mkdirSync(join(box, "home"));
    symlinkSync("target/child", join(box, "link"));
    symlinkSync("../target/assets.yaml", join(box, "home/assets.yaml"));
    writeFileSync(join(box, ".forge-states.json"), open(10));
    writeFileSync(join(box, "home/.forge-states.json"), open(30));
    writeFileSync(join(box, "target/.forge-states.json"), open(20));
    // `join` would drop `link/..` before anything follows the link.
    for (const assets of [`${box}/link/../assets.yaml`, `${box}/home/assets.yaml`]) {
      const value: Value = { ...base, assets };
      const [expected] = python([["board", value]]) as [[string[], string[]]];
      const [line = ""] = expected[0];
      assert.ok(line.includes("20 open total"), line);
      const { lines, actions } = run(value);
      assert.deepEqual([lines, actions], expected, assets);
    }
  } finally {
    rmSync(box, { recursive: true, force: true });
  }
});
