import assert from "node:assert/strict";
import { chmodSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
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
    const grants = [
      "model-x@max",
      { target: "model-x", when: { risk: ["high"] } },
      { target: "model-x", until: "2026-12-26T13:00:00Z" },
    ];
    const cases = [
      {
        name: "quota headroom approval",
        rows: [entry],
        discovery: true,
        emergency: true,
        grants: [{ target: "model-x", when: { min_headroom: 25 } }],
        headroom: true,
        code: 3,
      },
      {
        name: "standing emergency approval",
        rows: [entry],
        discovery: true,
        emergency: true,
        grants,
        code: 3,
      },
      {
        name: "conditional emergency approval",
        rows: [entry],
        discovery: true,
        emergency: true,
        grants: grants.slice(0, 2),
        code: 0,
      },
      { name: "non-land resume", rows: [{ ...entry, kind: "resume", needs: "beta/T2" }], code: 0 },
      { name: "other item", rows: [{ ...entry, ref: "different" }], code: 0 },
      {
        name: "usable and duplicate",
        rows: [entry, entry],
        discovery: true,
        code: 3,
        output: pythonRegex("usable now.*×2"),
      },
      {
        name: "soon",
        rows: [entry],
        discovery: true,
        reset: "14",
        code: 3,
        output: pythonRegex("14:02:00"),
      },
      {
        name: "later",
        rows: [{ ...entry, kind: "resume", after: "2026-12-27T12:00:00Z" }],
        discovery: true,
        reset: "17",
        code: 0,
        output: pythonRegex("17:02:00"),
      },
      {
        name: "unknown",
        rows: [entry],
        discovery: true,
        reset: "",
        code: 0,
        output: pythonRegex("renews unknown"),
      },
      {
        name: "no matching model",
        rows: [entry],
        code: 0,
        output: pythonRegex("no matching model offered"),
      },
      {
        name: "unscoped",
        defer: true,
        rows: [{ ...entry, ref: "current-task" }],
        code: 3,
        output: pythonRegex("clear and retry"),
      },
      {
        name: "discovered alias",
        rows: [entry],
        discovery: true,
        alias: true,
        code: 3,
        output: pythonRegex("usable now"),
      },
      {
        name: "alias uses the shared reset",
        rows: [entry],
        discovery: true,
        alias: true,
        reset: "14",
        code: 3,
        output: pythonRegex("14:02:00"),
      },
      { name: "non-high local", rows: [entry], discovery: true, risk: "low", code: 0 },
    ];
    for (const c of cases) {
      writeFileSync(
        catalog,
        `models:\n  - id: model-x\n    family: beta\n    scores: {high: 90}\n${c.emergency === true ? "    cost: emergency\n" : ""}`,
      );
      const pool =
        c.discovery === true
          ? [
              {
                id: "pool-a",
                family: "beta",
                ...(c.alias === true ? { aliases: ["host.one/route"] } : {}),
                ...(c.headroom === true ? { used_percent: 40 } : {}),
                status: c.reset === undefined ? "ok" : "exhausted",
                ...(c.reset !== undefined && c.reset !== ""
                  ? { exhausted_until: `2026-12-26T${c.reset}:00:00+00:00` }
                  : {}),
              },
            ]
          : [];
      writeFileSync(
        fx.assets,
        JSON.stringify({
          preferences: { review: { cross_family_high_risk: false }, approved_emergency: c.grants },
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
        ...(c.discovery === true
          ? ["--available", c.alias === true ? "host.one/route:model-x" : "pool-a:model-x"]
          : []),
      ];
      rmSync(ledger + ".gates.json", { force: true });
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
      const index = ledger + ".gates.json";
      const indexText = () => {
        try {
          return readFileSync(index, "utf8");
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          return "{}";
        }
      };
      const pythonIndex = JSON.parse(indexText()) as Record<string, { followups: string[] }>;
      rmSync(ledger + ".gates.json", { force: true });
      writeFileSync(ledger, baseline);
      const state = join(fx.dir, "state");
      const before = readdirSync(state);
      const ledgerBefore = readFileSync(ledger);
      const assetsBefore = readFileSync(fx.assets);
      const ts = landCheckCmd(args, { cwd: fx.repo, env: fx.env });
      if (c.headroom === true || c.defer === true || (c.alias === true && ts.status === "defer")) {
        assert.deepEqual(ts, {
          status: "defer",
          reason:
            c.headroom === true
              ? "reviewer selection: emergency approval depends on quota headroom"
              : c.alias === true
                ? "reviewer selection: provider aliases need the harness view"
                : "followup-association",
        });
        assert.deepEqual(readdirSync(state), before);
        assert.deepEqual(readFileSync(ledger), ledgerBefore);
        assert.deepEqual(readFileSync(fx.assets), assetsBefore);
        continue;
      }

      assert.deepEqual(ts, { status: "handled", ...py }, c.name);
      assert.deepEqual(gates(), expected, c.name);
      const nativeIndex = JSON.parse(indexText()) as typeof pythonIndex;
      assert.deepEqual(
        Object.values(nativeIndex).map((g) => g.followups),
        Object.values(pythonIndex).map((g) => g.followups),
        c.name,
      );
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

void test("forge followup associations match the Python hold boundary", async (t) => {
  const repo = "github.com/org/demo";
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  try {
    const target = `${repo}#7`;
    const adapter = join(fx.dir, "adapter");
    const ledger = join(fx.dir, "state/forge.jsonl");
    const receipt = join(fx.dir, "receipt.json");
    const catalog = join(fx.dir, "catalog.yaml");
    const forgeState = {
      repo,
      linked_issues: ["github.com/Org/Demo#9"],
      target,
      base: fx.base,
      head: fx.head,
      base_ref: "main",
      draft: false,
      merge_queue: false,
    };
    writeFileSync(
      adapter,
      `#!/usr/bin/env python3
import json, sys
op = json.load(sys.stdin)["operation"]
if op == "read": print(${JSON.stringify(JSON.stringify(forgeState))})
elif op == "status": print('{"status":"not admitted"}')
elif op == "merge": print(json.dumps({"status":"merged","sha":"${fx.head}"}))
else: sys.exit(2)
`,
    );
    chmodSync(adapter, 0o755);
    writeFileSync(catalog, "models:\n  - id: model-x\n    family: beta\n    scores: {high: 90}\n");
    const label = "demo-task";
    const unscoped = (ref: string) => ({
      ref,
      defer: true,
      code: 3,
      phrase: pythonRegex("associate pending review"),
    });
    const cases: {
      ref: string;
      defer?: boolean;
      associated?: boolean;
      oneCall?: boolean;
      code: number;
      phrase: RegExp;
    }[] = [
      { ...unscoped(`https://${repo}/ISSUES/9`), oneCall: true },
      ...[`${repo}#9`, "https:-github.com-org-demo-issues-9"].map((ref) => ({
        ref,
        oneCall: true,
        code: 3,
        phrase: pythonRegex("usable now"),
      })),
      ...["v1.0-task", "release-1.0", "org/demo#7", "Org/Demo#7", "org/demo.git#7"].map(unscoped),
      ...["commits/abcdef1234", "diffs", "overview", "commits/deadbeef?foo=bar"].map((path) =>
        unscoped(`https://${repo}/pull/7/${path}`),
      ),
      { ref: `${repo}#9`, code: 0, phrase: pythonRegex("action: pass the receipt") },
      unscoped("https:-github.com-org-demo-pull-7-commits-abcdef1234"),
      {
        ref: "github.com/org/demo#8",
        code: 0,
        phrase: pythonRegex("action: pass the receipt"),
      },
      {
        ref: "https://github.com/org/demo/pull/7",
        defer: true,
        code: 3,
        phrase: pythonRegex("legacy_item_refs"),
      },
      { ref: label, defer: true, code: 3, phrase: pythonRegex("legacy_item_refs") },
      { ref: label, associated: true, code: 3, phrase: pythonRegex("usable now") },
      { ref: target, code: 3, phrase: pythonRegex("usable now") },
    ];
    for (const c of cases) {
      await t.test(c.ref, () => {
        const legacy =
          c.associated === true
            ? { legacy_item_refs: { [target]: { repo: "demo", ref: label } } }
            : {};
        writeFileSync(
          fx.assets,
          JSON.stringify({
            preferences: { review: { cross_family_high_risk: false, ...legacy } },
            providers: [{ id: "pool-a", family: "beta" }],
            followups: [{ kind: "preferred-review", ref: c.ref, needs: "!alpha/T2" }],
          }),
        );
        const args = [
          "--ref",
          target,
          "--risk",
          "high",
          "--repo-dir",
          fx.repo,
          "--adapter",
          adapter,
          "--target",
          target,
          ...(c.oneCall === true ? ["--operation", "merge"] : ["--write-receipt", receipt]),
          "--assets",
          fx.assets,
          "--ledger",
          ledger,
          "--catalog",
          catalog,
          "--available",
          "pool-a:model-x",
        ];
        const seed = () => {
          rmSync(ledger + ".gates.json", { force: true });
          rmSync(receipt, { force: true });
          writeFileSync(
            ledger,
            JSON.stringify(
              cleanRow(c.associated === true ? label : target, fx.base, fx.head, "review-1"),
            ) + "\n",
          );
        };
        seed();
        const py = runPy(args, fx.repo, fx.env);
        assert.equal(py.exitCode, c.code, py.stdout + py.stderr);
        assert.match(py.stdout, c.phrase);
        seed();
        const state = join(fx.dir, "state");
        const before = readdirSync(state);
        const ledgerBefore = readFileSync(ledger);
        const assetsBefore = readFileSync(fx.assets);
        const ts = landCheckCmd(args, { cwd: fx.repo, env: fx.env });
        if (c.defer === true) {
          assert.deepEqual(ts, { status: "defer", reason: "followup-association" });
          assert.deepEqual(readdirSync(state), before);
          assert.deepEqual(readFileSync(ledger), ledgerBefore);
          assert.deepEqual(readFileSync(fx.assets), assetsBefore);
          return;
        }

        assert.deepEqual(ts, { status: "handled", ...py }, c.ref);
      });
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
