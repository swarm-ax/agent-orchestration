import assert from "node:assert/strict";
import test from "node:test";

import { blake2b8Hex } from "./blake2b8.ts";
import { boardPage } from "./board-json.ts";
import type { BoardProjection } from "./board-view.ts";
import { board, runCases } from "./harness.process.test.ts";

const NOW = "2026-12-01T12:00:00Z";
const planMtime = Date.parse(NOW) / 1000;
const OWNED = (note: string): string =>
  [
    "Owner thread: owner-1",
    "",
    "## Current state",
    "",
    "| ID | Item | State | Needs owner | Note |",
    "| --- | --- | --- | --- | --- |",
    `| a1 | A | pending | no | ${note} |`,
    "",
  ].join("\n");

const DONE = [
  "Owner thread: owner-1",
  "",
  "## Current state",
  "",
  "| ID | Item | State | Needs owner | Note |",
  "| --- | --- | --- | --- | --- |",
  "| a1 | A | done | no | ok |",
  "",
].join("\n");

const THREAD_ORDER = [
  "Owner thread: owner-1",
  "",
  "## Current state",
  "",
  "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
  "| --- | --- | --- | --- | --- | --- |",
  '| a1 | A | in progress | no | alpha, 2, beta, 0 | {"alpha":"codex","2":"claude","beta":"gemini","0":"codex"} |',
  "",
].join("\n");

const THREAD_DUP = [
  "Owner thread: owner-1",
  "",
  "## Current state",
  "",
  "| ID | Item | State | Needs owner | Threads | Thread harnesses |",
  "| --- | --- | --- | --- | --- | --- |",
  '| a1 | A | in progress | no | alpha, 1, alpha, 0 | {"alpha":"codex","1":"claude","0":"gemini"} |',
  "",
].join("\n");

const twoPlanSig = blake2b8Hex(JSON.stringify(["p1", "p2"]) + "\n");
const threePlanSig = blake2b8Hex(JSON.stringify(["p1", "p2", "p3"]) + "\n");

const multiPlans = {
  "plans/p1.md": OWNED("a".repeat(1_200)),
  "plans/p2.md": OWNED("b".repeat(1_200)),
  "plans/p3.md": OWNED("c".repeat(1_200)),
};

await runCases([
  board("folded state prefixes match Unicode long s", ["--json", "--now", NOW], {
    home: { "plans/p1.md": OWNED("ok").replace("pending", "not ſtarted") },
    planMtime,
  }),
  board("json custom --limit paginates across plans", ["--json", "--limit", "2500", "--now", NOW], {
    home: multiPlans,
    planMtime,
  }),
  board(
    "json --cursor resumes at offset 1",
    ["--json", "--limit", "2500", "--cursor", `p1-${threePlanSig}`, "--now", NOW],
    {
      home: multiPlans,
      planMtime,
    },
  ),
  board(
    "json --cursor resumes at last plan with null next_cursor",
    ["--json", "--limit", "2500", "--cursor", `p2-${threePlanSig}`, "--now", NOW],
    {
      home: multiPlans,
      planMtime,
    },
  ),
  board(
    "json --limit with leading plus and whitespace parses",
    ["--json", "--limit", " +2500 ", "--now", NOW],
    {
      home: multiPlans,
      planMtime,
    },
  ),
  board(
    "json stale --cursor signature returns action",
    ["--json", "--cursor", `p1-${"0".repeat(16)}`, "--now", NOW],
    {
      home: { "plans/p1.md": OWNED("ok"), "plans/p2.md": OWNED("ok") },
      planMtime,
    },
  ),
  board(
    "json out-of-range --cursor offset returns action",
    ["--json", "--cursor", `p2-${twoPlanSig}`, "--now", NOW],
    {
      home: { "plans/p1.md": OWNED("ok"), "plans/p2.md": OWNED("ok") },
      planMtime,
    },
  ),
  board(
    "json --fields projects subset with plans",
    ["--json", "--fields", "plans,language,language", "--now", NOW],
    {
      home: { "plans/p1.md": OWNED("ok") },
      planMtime,
    },
  ),
  board(
    "json --fields omits plans key when excluded",
    ["--json", "--fields", "language,skipped", "--now", NOW],
    {
      home: { "plans/p1.md": OWNED("ok") },
      planMtime,
    },
  ),
  board(
    "json --fields accepts optional board fields and warns on unknown",
    ["--json", "--fields", "language,backlog,close_due,zeta,alpha", "--now", NOW],
    {
      home: { "plans/p1.md": OWNED("ok") },
      planMtime,
    },
  ),
  board(
    "json --fields without plans combined with --cursor is stale",
    ["--json", "--fields", "language", "--cursor", `p1-${twoPlanSig}`, "--now", NOW],
    {
      home: { "plans/p1.md": OWNED("ok"), "plans/p2.md": OWNED("ok") },
      planMtime,
    },
  ),
  board("json --limit below minimum defers to argparse", ["--json", "--limit", "1024"], {
    defers: true,
  }),
  board(
    "json invalid repeated --limit defers to argparse",
    ["--json", "--limit", "bad", "--limit", "4096"],
    {
      defers: true,
    },
  ),
  board("json invalid --cursor defers to argparse", ["--json", "--cursor", "p0-0123456789abcdef"], {
    defers: true,
  }),
  board("json invalid --fields defers to argparse", ["--json", "--fields", "BadField"], {
    defers: true,
  }),
  board("--limit without --json defers to argparse", ["--limit", "4096"], {
    defers: true,
  }),
  board("json thread_harnesses preserves numeric key order", ["--json", "--now", NOW], {
    home: { "plans/p1.md": THREAD_ORDER },
    planMtime,
  }),
  board("json thread_harnesses deduplicates keeping first position", ["--json", "--now", NOW], {
    home: { "plans/p1.md": THREAD_DUP },
    planMtime,
  }),
  board("json unix epoch mtime emits exact age_hours", ["--json", "--now", NOW], {
    home: { "plans/p1.md": DONE },
    planMtime: 0,
  }),
]);

function syntheticProjection(mtime: number, age: number): BoardProjection {
  return {
    views: [
      {
        plan: {
          slug: "p1",
          owner: "owner-1",
          rows: [],
          mtime,
          holds: [],
          held: new Set(),
          closed: false,
          span: true,
          hasRepo: false,
          repo: null,
          reportsTo: null,
          paused: false,
        },
        rows: [],
        path: "plans/p1.md",
        age,
        stale: false,
      },
    ],
    skipped: 0,
    needsOwner: 0,
    asked: new Map(),
    close: [],
    decision: "ok: 0 item(s) across 1 plan(s); none needs the owner",
    advisory: undefined,
    backlog: [],
  };
}

void test("boardPage formats Python scientific notation and rejects dates outside year 1–9999", () => {
  const env = { cwd: "/tmp", home: "/tmp", assetsPath: "assets.yaml", env: {} };
  const parsed = { flags: new Map<string, string | true>() };
  const res = boardPage(env, parsed, "/tmp/plans", "en", syntheticProjection(planMtime, 1e8));
  assert.equal(res.kind, "handled");
  assert.ok(res.stdout.includes('"age_hours":100000000.0'), res.stdout);
  const large = boardPage(env, parsed, "/tmp/plans", "en", syntheticProjection(planMtime, 1e16));
  assert.equal(large.kind, "handled");
  assert.ok(large.stdout.includes('"age_hours":1e+16'), large.stdout);
  // Year 0000 is representable in JS Date but not in Python datetime.
  const year0000 = Date.parse("0000-01-01T00:00:00Z") / 1000;
  assert.throws(() => boardPage(env, parsed, "/tmp/plans", "en", syntheticProjection(year0000, 1)));
});

void test("renderPlanPage returns schema-1 action error envelope when plan id does not fit", () => {
  const env = { cwd: "/tmp", home: "/tmp", assetsPath: "assets.yaml", env: {} };
  const parsed = { flags: new Map<string, string | true>([["--limit", "2048"]]) };
  const proj = syntheticProjection(planMtime, 1);
  const first = proj.views[0];
  assert.ok(first !== undefined);
  first.plan.slug = "p".repeat(2_000);
  const res = boardPage(env, parsed, "/tmp/plans", "en", proj);
  assert.equal(res.kind, "handled");
  assert.equal(res.exitCode, 1);
  const body = JSON.parse(res.stdout) as {
    schema: number;
    ok: boolean;
    decision: { kind: string; code: number; summary: string; next: string | null };
    warnings: string[];
    data: Record<string, unknown>;
    truncated: boolean;
    next_cursor: string | null;
  };
  assert.deepEqual(body, {
    schema: 1,
    ok: false,
    decision: {
      kind: "action",
      code: 1,
      summary: "use a larger board --limit to fit the plan identifier",
      next: "use a larger board --limit to fit the plan identifier",
    },
    warnings: [],
    data: {},
    truncated: false,
    next_cursor: null,
  });
});

void test("omitData measures with truncated:false before setting truncated:true", () => {
  const env = { cwd: "/tmp", home: "/tmp", assetsPath: "assets.yaml", env: {} };
  const hint = "rerun with --fields or a larger --limit for omitted data";
  const decision = `ok: ${"x".repeat(1_890)}`;
  const proj: BoardProjection = {
    views: [],
    skipped: 0,
    needsOwner: 0,
    asked: new Map(),
    close: [],
    decision,
    advisory: undefined,
    backlog: ["b".repeat(500)],
  };
  const measured =
    Buffer.byteLength(
      JSON.stringify({
        schema: 1,
        ok: true,
        decision: { kind: "ok", code: 0, summary: decision.slice(4), next: null },
        warnings: [hint],
        data: {},
        truncated: false,
        next_cursor: null,
      }) + "\n",
      "utf8",
    ) - 1;
  assert.ok(measured >= 2048, `expected limit >= 2048, got ${measured}`);
  const parsed = { flags: new Map<string, string | true>([["--limit", String(measured)]]) };
  const res = boardPage(env, parsed, "/tmp/plans", "en", proj);
  assert.equal(res.kind, "handled");
  assert.equal(res.exitCode, 0);
  const body = JSON.parse(res.stdout) as {
    decision: { kind: string; code: number; summary: string; next: string | null };
    warnings: string[];
    truncated: boolean;
  };
  assert.equal(body.decision.kind, "action");
  assert.equal(body.decision.summary, hint);
  assert.equal(body.decision.next, hint);
  assert.deepEqual(body.warnings, []);
  assert.equal(body.truncated, true);
});
