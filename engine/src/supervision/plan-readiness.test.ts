// Plan readiness mirror (issue #2761, slice 2): After: parsing (including empty entries),
// unsettled dispatch receipts, planHeld/prIssue extraction, readyItemIds parity with real
// `orch.py item ready --json`, and silent v1 plan-index cache migration (CACHE_MIGRATION_OUTPUT).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import * as supervision from "./entry.ts";
import { readyItemIds, runFleetTick, type PlanInput } from "./entry.ts";
import { indexPlans } from "./plan-index.ts";
import { readPlans } from "./plans.ts";

const INDEX = ".supervision.index.json";
const HOUR_AGO = new Date(Date.now() - 3_600_000);
const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "orch-plan-readiness-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function put(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, name), text);
    utimesSync(join(dir, name), HOUR_AGO, HOUR_AGO);
  }
}

function callReadyItemIds(plan: PlanInput | undefined): string[] {
  assert.ok(plan !== undefined, "expected plan to be present");
  return readyItemIds(plan);
}

function callReadyItemIdsAt(plan: PlanInput | undefined, planPath: string): string[] {
  assert.ok(plan !== undefined, "expected plan to be present");
  const lazy = (supervision as Record<string, unknown>).readyItemIdsForPath;
  if (typeof lazy === "function") {
    return (lazy as (plan: PlanInput, path: string) => string[])(plan, planPath);
  }
  return readyItemIds(plan);
}

function orchReady(dir: string, planName: string) {
  return spawnSync(
    "python3",
    ["-I", ORCH_PY, "item", "ready", planName, "--plans-dir", dir, "--json"],
    { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir, _AO_HANDED_OFF: "1" } },
  );
}

/** Write a v1 index shaped like origin/main (no planHeld, after, or prIssue). */
function writeLegacyV1Index(dir: string): void {
  indexPlans(dir, { maxChars: 200, home: dir });
  const indexPath = join(dir, INDEX);
  const raw = JSON.parse(readFileSync(indexPath, "utf8")) as {
    v: number;
    written_at: string;
    for: { max_chars: number; home: string };
    entries: Record<string, { plan?: Record<string, unknown> }>;
  };
  raw.v = 1;
  for (const entry of Object.values(raw.entries)) {
    if (entry.plan === undefined) continue;
    delete entry.plan.planHeld;
    delete entry.plan.reserved;
    delete entry.plan.dispatchUnreadable;
    const items = entry.plan.items as Record<string, unknown>[] | undefined;
    if (items === undefined) continue;
    for (const item of items) {
      delete item.after;
      delete item.prIssue;
    }
  }
  writeFileSync(indexPath, JSON.stringify(raw) + "\n");
}

void test("CACHE_MIGRATION_OUTPUT: v1 index without readiness fields migrates quietly once without version bump", () => {
  withDir((dir) => {
    put(dir, {
      "deps.md": [
        "# deps",
        "",
        "## Current state",
        "",
        "- Owner thread: own-1",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | PR / issue | Threads |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| A | target | pending | no | B | #42 | |",
        "| B | dep | merged | no | | | |",
        "",
      ].join("\n"),
      "plain.md": [
        "# plain",
        "",
        "## Current state",
        "",
        "- Owner thread: own-2",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | Threads |",
        "| --- | --- | --- | --- | --- |",
        "| P1 | work | in progress | no | t-1 |",
        "",
      ].join("\n"),
    });

    writeLegacyV1Index(dir);

    const migrated = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual(migrated.notes, [], "migration must emit zero notes");
    assert.deepEqual([migrated.read, migrated.parsed, migrated.written], [2, 2, true]);

    const deps = migrated.plans.find((p) => p.slug === "deps");
    const plain = migrated.plans.find((p) => p.slug === "plain");
    assert.ok(deps !== undefined);
    assert.ok(plain !== undefined);
    assert.equal(deps.planHeld, false);
    assert.equal(plain.planHeld, false);
    const itemA = deps.items.find((i) => i.id === "A");
    assert.ok(itemA !== undefined);
    assert.deepEqual(itemA.after, ["B"]);
    assert.equal(itemA.prIssue, "#42");

    const disk = JSON.parse(readFileSync(join(dir, INDEX), "utf8")) as {
      v: number;
      entries: Record<string, { plan?: Record<string, unknown> }>;
    };
    assert.equal(disk.v, 1, "cache VERSION must stay 1");
    assert.equal(disk.entries["deps.md"]?.plan?.planHeld, false);
    assert.equal(disk.entries["plain.md"]?.plan?.planHeld, false);

    // Extra Markdown reads must happen ONCE, not on every tick.
    const warm = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual([warm.read, warm.parsed, warm.written], [0, 0, false]);
    assert.deepEqual(warm.notes, []);
    assert.deepEqual(warm.plans, migrated.plans);
  });
});

void test("CACHE_MIGRATION_OUTPUT: supervise on legacy v1 index with providers: [] has zero migration notes or errors", () => {
  withDir((dir) => {
    const assetsPath = join(dir, "assets.yaml");
    writeFileSync(
      assetsPath,
      [
        "providers: []",
        "preferences:",
        "  tick:",
        "    sources: local",
        "  fleet:",
        "    supervisor: on",
        "    supervisor_plans_dirs:",
        `      - ${dir}`,
        "",
      ].join("\n"),
    );
    put(dir, {
      "one.md": [
        "# one",
        "",
        "## Current state",
        "",
        "- Owner thread: own-1",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | task | pending | no | B | |",
        "| B | dep | merged | no | | |",
        "",
      ].join("\n"),
      ".conversations.snapshot.json": JSON.stringify({ threads: [] }),
    });

    writeLegacyV1Index(dir);

    const first = runFleetTick(
      {
        assets: assetsPath,
        now: "2026-12-29T01:00:00Z",
        env: { HOME: dir },
        home: dir,
      },
      "supervise",
    );
    if (first.status !== "fleet") assert.fail(JSON.stringify(first));
    assert.deepEqual(first.notes, []);
    assert.deepEqual(first.errors, []);

    const second = runFleetTick(
      {
        assets: assetsPath,
        now: "2026-12-29T01:05:00Z",
        env: { HOME: dir },
        home: dir,
      },
      "supervise",
    );
    if (second.status !== "fleet") assert.fail(JSON.stringify(second));
    assert.deepEqual(second.notes, []);
    assert.deepEqual(second.errors, []);
    assert.deepEqual([second.stats.read, second.stats.parsed], [0, 0]);
  });
});

void test("AFTER_EMPTY_DEP: empty After entries match real orch.py item ready --json", () => {
  const cases: [string, boolean][] = [
    ["B,", false],
    [",B", false],
    ["B,,C", false],
    ["B, C", true],
    ["   ", true],
  ];
  for (const [afterCell, expectReady] of cases) {
    withDir((dir) => {
      put(dir, {
        "own.md": [
          "# own",
          "",
          "## Current state",
          "",
          "- Owner thread: owner-a",
          "",
          "### Items",
          "| ID | Item | State | Needs owner | After | Threads |",
          "| --- | --- | --- | --- | --- | --- |",
          `| A | target | pending | no | ${afterCell} | |`,
          "| B | dep b | merged | no | | |",
          "| C | dep c | merged | no | | |",
          "",
        ].join("\n"),
      });

      const py = orchReady(dir, "own.md");
      assert.equal(py.status, 0, py.stderr);
      const pyReady = (
        JSON.parse(py.stdout) as { data: { ready: { id: string }[] } }
      ).data.ready.map((r) => r.id);
      assert.equal(pyReady.includes("A"), expectReady, `orch.py for ${JSON.stringify(afterCell)}`);

      const indexed = indexPlans(dir, { maxChars: 200, home: dir });
      const direct = readPlans(dir, 200, dir);
      assert.deepEqual(
        indexed.plans,
        direct.plans,
        `index vs direct for ${JSON.stringify(afterCell)}`,
      );
      const ready = callReadyItemIds(indexed.plans[0]);
      assert.deepEqual(ready, pyReady, `TS vs orch.py for ${JSON.stringify(afterCell)}`);
    });
  }
});

void test("AFTER_FEFF: After cell preserves U+FEFF and trims Unicode spaces like orch.py item ready --json", () => {
  const cases: [string, string, boolean][] = [
    ["trailing-feff", "B\uFEFF", false],
    ["leading-feff", "\uFEFFB", false],
    ["nbsp", "B\u00A0", true],
    ["em-space", "B\u2003", true],
  ];
  for (const [label, afterCell, expectReady] of cases) {
    withDir((dir) => {
      put(dir, {
        "own.md": [
          "# own",
          "",
          "## Current state",
          "",
          "- Owner thread: owner-a",
          "",
          "### Items",
          "| ID | Item | State | Needs owner | After | Threads |",
          "| --- | --- | --- | --- | --- | --- |",
          `| A | target | pending | no | ${afterCell} | |`,
          "| B | dep b | merged | no | | |",
          "",
        ].join("\n"),
      });

      const py = orchReady(dir, "own.md");
      assert.equal(py.status, 0, py.stderr);
      const pyReady = (
        JSON.parse(py.stdout) as { data: { ready: { id: string }[] } }
      ).data.ready.map((r) => r.id);
      assert.equal(pyReady.includes("A"), expectReady, `orch.py for ${label}`);

      const indexed = indexPlans(dir, { maxChars: 200, home: dir });
      const direct = readPlans(dir, 200, dir);
      assert.deepEqual(indexed.plans, direct.plans, `index vs direct for ${label}`);
      assert.deepEqual(callReadyItemIds(indexed.plans[0]), pyReady, `TS vs orch.py for ${label}`);
    });
  }
});

void test("RESERVED_READY: dispatch receipt shapes and fail-closed behavior match orch.py item ready --json", () => {
  const planText = [
    "# own",
    "",
    "## Current state",
    "",
    "- Owner thread: owner-a",
    "",
    "### Items",
    "| ID | Item | State | Needs owner | Threads |",
    "| --- | --- | --- | --- | --- |",
    "| I1 | task | pending | no | |",
    "",
  ].join("\n");
  const key = "launch-" + "a".repeat(32);

  // Fail closed on empty, corrupt, non-object array, and item-only receipt.
  for (const [label, content, expectPyStatus] of [
    ["empty", "", 1],
    ["corrupt", "{corrupt", 1],
    ["array", "[]", 1],
    ["item-only", JSON.stringify({ [key]: { item: "I1" } }), 1],
    [
      "unsettled",
      JSON.stringify({ [key]: { item: "I1", step: "implementation", state: "pending" } }),
      0,
    ],
  ] as const) {
    withDir((dir) => {
      put(dir, { "own.md": planText, "own.md.dispatch.json": content });
      const py = orchReady(dir, "own.md");
      assert.equal(py.status, expectPyStatus, `orch.py status for ${label}: ${py.stderr}`);
      if (expectPyStatus === 0) {
        const pyReady = (JSON.parse(py.stdout) as { data: { ready: unknown[] } }).data.ready;
        assert.deepEqual(pyReady, [], `orch.py ready for ${label}`);
      }
      const indexed = indexPlans(dir, { maxChars: 200, home: dir });
      const ready = callReadyItemIdsAt(indexed.plans[0], join(dir, "own.md"));
      assert.deepEqual(ready, [], `TS ready for ${label}`);
    });
  }

  // Empty object, settled with thread, settled with retired -> ready.
  for (const [label, content] of [
    ["empty-object", "{}"],
    [
      "settled-thread",
      JSON.stringify({
        [key]: { item: "I1", step: "implementation", state: "pending", thread: "t-1" },
      }),
    ],
    [
      "settled-retired",
      JSON.stringify({
        [key]: { item: "I1", step: "implementation", state: "pending", retired: "item closed" },
      }),
    ],
  ] as const) {
    withDir((dir) => {
      put(dir, { "own.md": planText, "own.md.dispatch.json": content });
      const py = orchReady(dir, "own.md");
      assert.equal(py.status, 0, `orch.py for ${label}: ${py.stderr}`);
      const pyReady = (
        JSON.parse(py.stdout) as { data: { ready: { id: string }[] } }
      ).data.ready.map((r) => r.id);
      const indexed = indexPlans(dir, { maxChars: 200, home: dir });
      assert.deepEqual(
        callReadyItemIdsAt(indexed.plans[0], join(dir, "own.md")),
        pyReady,
        `TS vs orch.py for ${label}`,
      );
    });
  }

  // Reserved then settled on the same warm plan index (dispatch file is read live).
  withDir((dir) => {
    put(dir, {
      "own.md": planText,
      "own.md.dispatch.json": JSON.stringify({
        [key]: { item: "I1", step: "implementation", state: "pending" },
      }),
    });
    const reserved = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual(callReadyItemIdsAt(reserved.plans[0], join(dir, "own.md")), []);

    writeFileSync(
      join(dir, "own.md.dispatch.json"),
      JSON.stringify({
        [key]: { item: "I1", step: "implementation", state: "pending", thread: "t-9" },
      }),
    );
    const settled = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual([settled.read, settled.parsed], [0, 0]);
    const py = orchReady(dir, "own.md");
    assert.equal(py.status, 0, py.stderr);
    const pyReady = (JSON.parse(py.stdout) as { data: { ready: { id: string }[] } }).data.ready.map(
      (r) => r.id,
    );
    assert.deepEqual(callReadyItemIdsAt(settled.plans[0], join(dir, "own.md")), pyReady);
    assert.deepEqual(pyReady, ["I1"]);
  });
});

void test("chained After dependency through merged item matches real orch.py item ready --json", () => {
  withDir((dir) => {
    put(dir, {
      "chain.md": [
        "# chain",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | base | merged | no | | |",
        "| B | mid | merged | no | A | |",
        "| C | ready leaf | pending | no | B | |",
        "| D | blocked leaf | pending | no | C | |",
        "",
      ].join("\n"),
    });
    const py = orchReady(dir, "chain.md");
    assert.equal(py.status, 0, py.stderr);
    const pyReady = (JSON.parse(py.stdout) as { data: { ready: { id: string }[] } }).data.ready.map(
      (r) => r.id,
    );
    const indexed = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual(callReadyItemIds(indexed.plans[0]), pyReady);
    assert.deepEqual(pyReady, ["C"]);
  });
});

void test("DISPATCH_COST: 30-repo fleet with providers: [] never reads .dispatch.json during tick/supervise", () => {
  withDir((root) => {
    const dirs: string[] = [];
    const key = "launch-" + "c".repeat(32);
    for (let i = 0; i < 30; i++) {
      const dir = join(root, `repo-${i}`);
      mkdirSync(dir);
      dirs.push(dir);
      put(dir, {
        [`p${i}.md`]: [
          `# p${i}`,
          "",
          "## Current state",
          "",
          `- Owner thread: own-${i}`,
          "",
          "### Items",
          "| ID | Item | State | Needs owner | Threads |",
          "| --- | --- | --- | --- | --- |",
          "| A | task | pending | no | |",
          "",
        ].join("\n"),
        [`p${i}.md.dispatch.json`]:
          i % 2 === 0
            ? JSON.stringify({ [key]: { item: "A", step: "implementation", state: "pending" } })
            : "{corrupt",
        ".conversations.snapshot.json": JSON.stringify({ threads: [] }),
      });
    }
    const assetsPath = join(root, "assets.yaml");
    writeFileSync(
      assetsPath,
      [
        "providers: []",
        "preferences:",
        "  tick:",
        "    sources: local",
        "  fleet:",
        "    supervisor: on",
        "    supervisor_plans_dirs:",
        ...dirs.map((d) => `      - ${d}`),
        "",
      ].join("\n"),
    );

    for (let tick = 0; tick < 7; tick++) {
      const res = runFleetTick(
        {
          assets: assetsPath,
          now: `2026-12-29T01:0${tick}:00Z`,
          env: { HOME: root },
          home: root,
        },
        "supervise",
      );
      if (res.status !== "fleet") assert.fail(JSON.stringify(res));
      if (tick > 0) assert.deepEqual([res.stats.read, res.stats.parsed], [0, 0]);
    }

    for (let i = 0; i < 30; i++) {
      const dir = dirs[i];
      assert.ok(dir !== undefined);
      const indexed = indexPlans(dir, { maxChars: 200, home: root });
      const plan = indexed.plans[0];
      assert.ok(plan !== undefined);
      assert.equal(plan.reserved, undefined, `repo-${i} index must not eagerly read dispatch`);
      assert.equal(
        plan.dispatchUnreadable,
        undefined,
        `repo-${i} index must not eagerly mark dispatch unreadable`,
      );
      const direct = readPlans(dir, 200, root).plans[0];
      assert.equal(direct?.reserved, undefined, `repo-${i} readPlans must not read dispatch`);
      assert.equal(
        direct?.dispatchUnreadable,
        undefined,
        `repo-${i} readPlans must not mark dispatch unreadable`,
      );
    }
  });
});

void test("DISPATCH_SCHEMA: full receipt file validation matches real orch.py item ready --json", () => {
  const planText = [
    "# own",
    "",
    "## Current state",
    "",
    "- Owner thread: owner-a",
    "",
    "### Items",
    "| ID | Item | State | Needs owner | Threads |",
    "| --- | --- | --- | --- | --- |",
    "| A | independent | pending | no | |",
    "| B | other | pending | no | |",
    "",
  ].join("\n");
  const lkey = "launch-" + "a".repeat(32);
  const mkey = "milestone-" + "a".repeat(32);
  const ckey = "complete-" + "a".repeat(32);

  const invalidCases: [string, unknown][] = [
    ["item-only-on-B", { [lkey]: { item: "B" } }],
    ["invalid-key", { "bad-key": { item: "B", step: "implementation", state: "pending" } }],
    ["thread-null", { [lkey]: { item: "B", step: "s", state: "pending", thread: null } }],
    ["retired-false", { [lkey]: { item: "B", step: "s", state: "pending", retired: false } }],
    ["retired-other", { [lkey]: { item: "B", step: "s", state: "pending", retired: "other" } }],
    ["applied-string", { [lkey]: { item: "B", step: "s", state: "pending", applied: "yes" } }],
    ["harness-number", { [lkey]: { item: "B", step: "s", state: "pending", harness: 1 } }],
    ["milestone-incomplete", { [mkey]: { item: "B", step: "s", state: "pending", report: false } }],
    [
      "complete-missing-thread",
      { [ckey]: { item: "B", step: "s", state: "pending", target: "t" } },
    ],
  ];

  for (const [label, payload] of invalidCases) {
    withDir((dir) => {
      put(dir, {
        "own.md": planText,
        "own.md.dispatch.json": JSON.stringify(payload),
      });
      const py = orchReady(dir, "own.md");
      assert.equal(py.status, 1, `expected orch.py exit 1 for ${label}`);
      const indexed = indexPlans(dir, { maxChars: 200, home: dir });
      assert.deepEqual(
        callReadyItemIdsAt(indexed.plans[0], join(dir, "own.md")),
        [],
        `expected fail-closed [] for ${label}`,
      );
    });
  }
});

void test("DISPATCH_SYMLINK: symlinked dispatch.json is followed like orch.py item ready --json", () => {
  withDir((dir) => {
    const key = "launch-" + "d".repeat(32);
    put(dir, {
      "own.md": [
        "# own",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | Threads |",
        "| --- | --- | --- | --- | --- |",
        "| A | task | pending | no | |",
        "",
      ].join("\n"),
      "receipt.json": JSON.stringify({
        [key]: { item: "A", step: "implementation", state: "pending", thread: "t1" },
      }),
    });
    symlinkSync(join(dir, "receipt.json"), join(dir, "own.md.dispatch.json"));

    const py = orchReady(dir, "own.md");
    assert.equal(py.status, 0, py.stderr);
    const pyReady = (JSON.parse(py.stdout) as { data: { ready: { id: string }[] } }).data.ready.map(
      (r) => r.id,
    );
    assert.deepEqual(pyReady, ["A"]);

    const indexed = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual(callReadyItemIdsAt(indexed.plans[0], join(dir, "own.md")), pyReady);
  });
});

void test("DISPATCH_UTF8_LINK: invalid UTF-8 byte in dispatch.json fails closed for regular file and symlink", () => {
  const key = "launch-" + "e".repeat(32);
  const badUtf8 = Buffer.concat([
    Buffer.from(`{"${key}":{"item":"A","step":"implementation","state":"pending","thread":"t-`),
    Buffer.from([0xff]),
    Buffer.from(`"}}`),
  ]);
  for (const useSymlink of [false, true]) {
    withDir((dir) => {
      put(dir, {
        "own.md": [
          "# own",
          "",
          "## Current state",
          "",
          "- Owner thread: owner-a",
          "",
          "### Items",
          "| ID | Item | State | Needs owner | Threads |",
          "| --- | --- | --- | --- | --- |",
          "| A | task | pending | no | |",
          "",
        ].join("\n"),
      });
      if (useSymlink) {
        writeFileSync(join(dir, "receipt.json"), badUtf8);
        symlinkSync(join(dir, "receipt.json"), join(dir, "own.md.dispatch.json"));
      } else {
        writeFileSync(join(dir, "own.md.dispatch.json"), badUtf8);
      }

      const py = orchReady(dir, "own.md");
      assert.equal(py.status, 1, `expected orch.py exit 1 (symlink=${useSymlink})`);

      const indexed = indexPlans(dir, { maxChars: 200, home: dir });
      assert.deepEqual(
        callReadyItemIdsAt(indexed.plans[0], join(dir, "own.md")),
        [],
        `expected fail-closed [] (symlink=${useSymlink})`,
      );
    });
  }
});

void test("CACHE_PARTIAL: legacy v1 unparsed entry with partial rows migrates quietly once", () => {
  withDir((dir) => {
    put(dir, {
      "partial.md": [
        "# partial",
        "",
        "## Current state",
        "",
        "- Owner thread: owner-a",
        "",
        "### Items",
        "| ID | Item | State | Needs owner | After | Threads |",
        "| --- | --- | --- | --- | --- | --- |",
        "| A | dependent | pending | no | B | |",
        "| B | base | pending | no | | |",
        "| C | short row |",
        "",
      ].join("\n"),
    });

    const py = orchReady(dir, "partial.md");
    assert.equal(py.status, 0, py.stderr);
    const pyReady = (JSON.parse(py.stdout) as { data: { ready: { id: string }[] } }).data.ready.map(
      (r) => r.id,
    );
    assert.deepEqual(pyReady, ["B"]);

    writeLegacyV1Index(dir);

    const migrated = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual([migrated.read, migrated.parsed, migrated.written], [1, 1, true]);
    assert.equal(
      migrated.notes.some((n) => n.startsWith("rebuilt the plan index")),
      false,
      `unexpected rebuild note: ${JSON.stringify(migrated.notes)}`,
    );
    assert.equal(migrated.notes.length, 1, "incomplete table note must be preserved");
    assert.deepEqual(callReadyItemIds(migrated.plans[0]), pyReady);

    const warm = indexPlans(dir, { maxChars: 200, home: dir });
    assert.deepEqual([warm.read, warm.parsed, warm.written], [0, 0, false]);
    assert.deepEqual(warm.notes, migrated.notes);
    assert.deepEqual(callReadyItemIds(warm.plans[0]), pyReady);
  });
});
