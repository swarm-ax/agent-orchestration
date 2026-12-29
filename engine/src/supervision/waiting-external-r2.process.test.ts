import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  evaluate,
  indexPlans,
  runFleetTick,
  type ConversationRow,
  type PlanInput,
} from "./entry.ts";

const AT_00 = "2026-12-29T01:00:00Z";
const NOW_15 = "2026-12-29T01:15:00Z";
const NOW_20 = "2026-12-29T01:20:00Z";
const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

function extRow(id: string, at: string = AT_00): ConversationRow {
  return {
    id,
    status: "waiting",
    last_run_outcome: "unknown",
    last_activity_at: at,
    pending_background_work: true,
    waiting_on: "external",
  };
}

function writeFleetAssets(assets: string, dirs: readonly string[]) {
  writeFileSync(
    assets,
    [
      "providers:",
      "  - id: p1",
      "    status: ok",
      "preferences:",
      "  tick:",
      "    sources: local",
      "  fleet:",
      "    supervisor: on",
      "    supervisor_plans_dirs:",
      ...dirs.map((dir) => `      - ${dir}`),
      "",
    ].join("\n"),
  );
}

void test("r2 #1: fleet dedup leaves ordinary two-repo envelopes intact and dedups waiting-external before write", () => {
  const root = mkdtempSync(join(tmpdir(), "we-r2-fleet-"));
  try {
    const dirA = join(root, "alpha");
    const dirB = join(root, "beta");
    for (const [dir, repo] of [
      [dirA, "o/alpha"],
      [dirB, "o/beta"],
    ] as const) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "plan.md"),
        [
          "# plan",
          "",
          "## Current state",
          "",
          "- Owner thread: coord",
          `- Repo: ${repo}`,
          "",
          "### Items",
          "| ID | Item | State | Needs owner | Threads |",
          "| --- | --- | --- | --- | --- |",
          "| L1 | lane | in progress | no | lane |",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, ".conversations.snapshot.json"),
        JSON.stringify({
          threads: [
            {
              id: "lane",
              status: "idle",
              last_run_outcome: "failed",
              last_activity_at: AT_00,
            },
          ],
        }),
      );
    }
    const assets = join(root, "assets.yaml");
    writeFleetAssets(assets, [dirA, dirB]);
    const ordinary = runFleetTick(
      { assets, env: { HOME: root }, home: root, now: NOW_20 },
      "supervise",
    );
    assert.equal(ordinary.status, "fleet");
    assert.equal(ordinary.envelopes.length, 2);

    // Waiting-external across two dirs writes ONLY one envelope in the run AND in the outboxes.
    const dirC = join(root, "ext-a");
    const dirD = join(root, "ext-b");
    for (const dir of [dirC, dirD]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "coord.md"),
        [
          "# coord",
          "",
          "## Current state",
          "",
          "- Owner thread: coord-owner",
          "",
          "### Items",
          "| ID | Item | State | Needs owner | Threads |",
          "| --- | --- | --- | --- | --- |",
          "| L1 | lane | in progress | no | lane-1 |",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, ".conversations.snapshot.json"),
        JSON.stringify({ threads: [extRow("lane-1", AT_00)] }),
      );
    }
    const extAssets = join(root, "ext-assets.yaml");
    writeFleetAssets(extAssets, [dirC, dirD]);
    const ext = runFleetTick(
      { assets: extAssets, env: { HOME: root }, home: root, now: NOW_20 },
      "supervise",
    );
    assert.equal(ext.status, "fleet");
    assert.equal(ext.envelopes.length, 1);
    const outC = existsSync(join(dirC, ".supervision.envelopes.jsonl"))
      ? readFileSync(join(dirC, ".supervision.envelopes.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
      : [];
    const outD = existsSync(join(dirD, ".supervision.envelopes.jsonl"))
      ? readFileSync(join(dirD, ".supervision.envelopes.jsonl"), "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
      : [];
    assert.equal(outC.length + outD.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("r2 #2: canonicalRef handles markdown links, query/fragment, trailing slash, .git, and distinct hosts", () => {
  const mkPlan = (prIssue: string): PlanInput => ({
    slug: "own",
    owner: "owner-a",
    repo: "o/r",
    items: [{ id: "I1", state: "pending", needs: false, threads: [], prIssue }],
  });
  const evalWith = (prIssue: string, ref: string) =>
    evaluate({
      now: NOW_15,
      day: "2026-12-29",
      stall: { minutes: 60 },
      plans: [mkPlan(prIssue)],
      threads: [extRow("owner-a")],
      hasAvailableProvider: true,
      resumeRefs: new Set([ref]),
    }).alerts;

  // Should suppress: markdown link, query, fragment, trailing slash, shorthand same host.
  assert.deepEqual(
    evalWith("[#42](https://github.com/o/r/pull/42)", "https://github.com/o/r/pull/42"),
    [],
  );
  assert.deepEqual(
    evalWith(
      "https://github.com/o/r/pull/42?diff=split#discussion_r123",
      "https://github.com/o/r/pull/42",
    ),
    [],
  );
  assert.deepEqual(evalWith("https://github.com/o/r/pull/42/", "o/r#42"), []);
  // Should NOT suppress: different host or different number.
  assert.equal(
    evalWith("https://forge.example/o/r/pull/42", "https://github.com/o/r/pull/42").length,
    1,
  );
  assert.equal(evalWith("https://forge.example/o/r/pull/42", "o/r#42").length, 1);
  assert.equal(
    evalWith("https://github.com/o/r/pull/420", "https://github.com/o/r/pull/42").length,
    1,
  );
  assert.equal(
    evalWith("https://github.com/o/r/pull/4", "https://github.com/o/r/pull/42").length,
    1,
  );
  // Multi-link cell: match ANY link, regardless of order; notify if none matches.
  assert.deepEqual(
    evalWith(
      "[#17](https://github.com/o/r/pull/17) [#42](https://github.com/o/r/pull/42)",
      "https://github.com/o/r/pull/42",
    ),
    [],
  );
  assert.deepEqual(
    evalWith(
      "[#42](https://github.com/o/r/pull/42) [#17](https://github.com/o/r/pull/17)",
      "https://github.com/o/r/pull/42",
    ),
    [],
  );
  assert.equal(
    evalWith(
      "[#17](https://github.com/o/r/pull/17) [#18](https://github.com/o/r/pull/18)",
      "https://github.com/o/r/pull/42",
    ).length,
    1,
  );
});

void test("r2 #3: empty, corrupt, or non-object dispatch.json fails closed; item-only receipt suppresses like orch.py", () => {
  const mkDir = (content: string) => {
    const dir = mkdtempSync(join(tmpdir(), "we-r2-disp-"));
    const planPath = join(dir, "own.md");
    writeFileSync(
      planPath,
      [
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
      ].join("\n"),
    );
    writeFileSync(planPath + ".dispatch.json", content);
    return dir;
  };
  for (const bad of ["", "{corrupt", "[]"]) {
    const dir = mkDir(bad);
    try {
      const py = spawnSync(
        "python3",
        ["-I", ORCH_PY, "item", "ready", "own.md", "--plans-dir", dir, "--json"],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "", HOME: dir, _AO_HANDED_OFF: "1" },
        },
      );
      assert.equal(py.status, 1, `expected orch.py exit 1 for ${JSON.stringify(bad)}`);
      const indexed = indexPlans(dir, { maxChars: 200, home: dir });
      const res = evaluate({
        now: NOW_15,
        day: "2026-12-29",
        stall: { minutes: 60 },
        plans: indexed.plans,
        threads: [extRow("owner-a")],
        hasAvailableProvider: true,
      });
      assert.deepEqual(res.alerts, [], `expected fail-closed for ${JSON.stringify(bad)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const key = "launch-" + "b".repeat(32);
  const minimal = mkDir(
    JSON.stringify({ [key]: { item: "I1", step: "implementation", state: "pending" } }),
  );
  try {
    const py = spawnSync(
      "python3",
      ["-I", ORCH_PY, "item", "ready", "own.md", "--plans-dir", minimal, "--json"],
      {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "", HOME: minimal, _AO_HANDED_OFF: "1" },
      },
    );
    assert.equal(py.status, 0, py.stderr);
    assert.deepEqual((JSON.parse(py.stdout) as { data: { ready: unknown[] } }).data.ready, []);
    const indexed = indexPlans(minimal, { maxChars: 200, home: minimal });
    const res = evaluate({
      now: NOW_15,
      day: "2026-12-29",
      stall: { minutes: 60 },
      plans: indexed.plans,
      threads: [extRow("owner-a")],
      hasAvailableProvider: true,
    });
    assert.deepEqual(res.alerts, []);
  } finally {
    rmSync(minimal, { recursive: true, force: true });
  }
});

void test("r2 #4: ownerless plan alone records no waiting-external claim; adding an owner delivers once", () => {
  const ownerless: PlanInput = {
    slug: "orphan",
    owner: null,
    items: [{ id: "L1", state: "in progress", needs: false, threads: ["lane-1"] }],
  };
  const first = evaluate({
    now: NOW_20,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [ownerless],
    threads: [extRow("lane-1")],
    hasAvailableProvider: true,
  });
  assert.deepEqual(first.alerts, []);
  assert.deepEqual(first.selected, []);
  assert.deepEqual(first.days, {});

  const owned: PlanInput = { ...ownerless, owner: "coord-1" };
  const second = evaluate({
    now: NOW_20,
    day: "2026-12-29",
    stall: { minutes: 60 },
    plans: [owned],
    threads: [extRow("lane-1")],
    claimed: first.days,
    hasAvailableProvider: true,
  });
  assert.equal(second.selected.length, 1);
  assert.equal(second.selected[0]?.owner, "coord-1");
});
