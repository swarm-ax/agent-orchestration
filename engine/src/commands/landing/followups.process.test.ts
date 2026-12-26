import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

void test("landing followups match Python decisions and record the same hold reasons", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const catalog = join(fx.dir, "catalog.yaml");
    const ledger = join(fx.dir, "state/followups.jsonl");
    writeFileSync(catalog, "models:\n  - id: model-x\n    family: beta\n    scores: {high: 90}\n");
    const now = "2026-12-26T12:00:00+00:00";
    const entry = {
      kind: "preferred-review",
      ref: "Item_1",
      needs: "!alpha/T2",
      thread: "review-thread",
      recorded_at: "2026-11-01T01:00:00Z",
    };
    const cases = [
      { name: "non-land resume", rows: [{ ...entry, kind: "resume", needs: "beta/T2" }], code: 0 },
      { name: "other item", rows: [{ ...entry, ref: "different" }], code: 0 },
      {
        name: "usable and duplicate",
        rows: [entry, entry],
        discovery: true,
        code: 3,
        output: /usable now.*×2/,
      },
      { name: "soon", rows: [entry], discovery: true, reset: "14", code: 3, output: /14:02:00/ },
      {
        name: "later",
        rows: [{ ...entry, kind: "resume", after: "2026-12-27T12:00:00Z" }],
        discovery: true,
        reset: "17",
        code: 0,
        output: /17:02:00/,
      },
      {
        name: "unknown",
        rows: [entry],
        discovery: true,
        reset: "",
        code: 0,
        output: /renews unknown/,
      },
      { name: "no matching model", rows: [entry], code: 0, output: /no matching model offered/ },
      {
        name: "unscoped",
        rows: [{ ...entry, ref: "current-task" }],
        code: 3,
        output: /clear and retry/,
      },
      { name: "non-high local", rows: [entry], discovery: true, risk: "low", code: 0 },
    ];
    for (const c of cases) {
      const pool = c.discovery
        ? [
            {
              id: "pool-a",
              family: "beta",
              status: c.reset === undefined ? "ok" : "exhausted",
              ...(c.reset ? { exhausted_until: `2026-12-26T${c.reset}:00:00+00:00` } : {}),
            },
          ]
        : [];
      writeFileSync(
        fx.assets,
        JSON.stringify({
          preferences: { review: { cross_family_high_risk: false } },
          providers: pool,
          followups: c.rows,
        }),
      );
      const args = [
        "--ref",
        "item-1",
        "--risk",
        c.risk ?? "high",
        "--repo-dir",
        fx.repo,
        "--base",
        fx.base,
        "--head",
        fx.head,
        "--now",
        now,
        "--assets",
        fx.assets,
        "--catalog",
        catalog,
        "--ledger",
        ledger,
        ...(c.discovery ? ["--available", "pool-a:model-x"] : []),
      ];
      const baseline = JSON.stringify(cleanRow("item-1", fx.base, fx.head, "rev-1")) + "\n";
      const gates = () =>
        readFileSync(ledger, "utf8")
          .trim()
          .split("\n")
          .slice(1)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .map(({ reason, inputs }) => [reason, inputs]);
      writeFileSync(ledger, baseline);
      const py = runPy(args, fx.repo, fx.env);
      assert.equal(py.exitCode, c.code, `${c.name}: ${JSON.stringify(py)}`);
      if (c.output) assert.match(py.stdout, c.output, c.name);
      const expected = gates();
      rmSync(ledger + ".gates.json", { force: true });
      writeFileSync(ledger, baseline);
      const ts = landCheckCmd(args, { cwd: fx.repo, env: fx.env });
      assert.deepEqual(ts, { status: "handled", ...py }, c.name);
      assert.deepEqual(gates(), expected, c.name);
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

void test("clear-followup defers before creating ledger state or editing assets", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const body =
      "followups:\n  - {kind: preferred-review, ref: current-task, needs: '!alpha/T2'}\n";
    writeFileSync(fx.assets, body);
    const state = join(fx.dir, "state");
    const before = readdirSync(state);
    const args = [
      "--ref",
      "item-1",
      "--risk",
      "high",
      "--repo-dir",
      fx.repo,
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
      "--ledger",
      join(state, "new", "ledger.jsonl"),
      "--clear-followup=current-task",
      "--entry",
      "abcdef0123456789",
    ];
    const ts = landCheckCmd(args, { cwd: fx.repo, env: fx.env });
    assert.equal(ts.status, "defer", JSON.stringify(ts));
    assert.deepEqual(readdirSync(state), before);
    assert.equal(readFileSync(fx.assets, "utf8"), body);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
