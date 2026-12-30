import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import contract from "../../contracts/model-views-v1.json" with { type: "json" };
import { environment, inBox, orch } from "../../tooling/parity/history-fixture.ts";
import { boardModels } from "../commands/board/board-models.ts";
import { runBoard } from "../commands/board/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runLedgerCommand } from "./entry.ts";

const ASSETS = `providers:
  - id: claude
    policy: normal
    efforts: [low, high]
    max_concurrent: 2
    groups:
      - name: main
        status: ok
`;

const line = (row: Record<string, unknown>): string => JSON.stringify(row) + "\n";

const stamp = (daysAgo: number, minute = 0): string =>
  new Date(Date.now() - daysAgo * 86_400_000 + minute * 60_000).toISOString().slice(0, 19) +
  "+00:00";

const STRATUM_LEDGER =
  line({
    ts: stamp(20),
    event: "select",
    repo: "orchard",
    ref: "a",
    run_id: "a",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    role: "implementer",
    complexity: "standard",
    risk: "low",
  }) +
  line({
    ts: stamp(20, 2),
    event: "complete",
    repo: "orchard",
    ref: "a",
    run_id: "a",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    role: "implementer",
    complexity: "standard",
    risk: "low",
    outcome: "ok",
  });

void test("model-views-v1.json matches TS and Python JSON examples byte for byte", () => {
  assert.equal(contract.schema, 1);
  for (const example of contract.examples) {
    const setup = {
      ...(example.cache_off ? { cacheOff: true as const } : {}),
      home:
        example.ledger_rows.length > 0
          ? { "assets.yaml": ASSETS, "ledger.jsonl": example.ledger_rows.map(line).join("") }
          : { "assets.yaml": ASSETS },
    };
    inBox(setup, (home, work, assetsPath) => {
      const env = environment(home, assetsPath);
      if (example.cache_off) env.AO_LEDGER_CACHE = "0";
      const actual = runLedgerCommand("history", example.argv, { cwd: work, assetsPath, env });
      assert.equal(actual.status, "handled", example.id);
      assert.equal(actual.exitCode, 0, example.id);
      assert.equal(actual.stderr, "", example.id);
      assert.equal(actual.stdout, example.expected_stdout, `TS mismatch for ${example.id}`);
      const expected = spawnSync("python3", ["-I", orch, "history", ...example.argv], {
        cwd: work,
        env,
        encoding: "utf8",
      });
      assert.equal(expected.status, 0, example.id);
      assert.equal(expected.stdout, example.expected_stdout, `Python mismatch for ${example.id}`);
      const parsed = JSON.parse(actual.stdout) as {
        events: Array<Record<string, unknown>>;
      } & Record<string, unknown>;
      assert.deepEqual(Object.keys(parsed), contract.top_level_keys, example.id);
      for (const event of parsed.events) {
        assert.deepEqual(Object.keys(event), contract.event_keys, example.id);
      }
    });
  }
});

void test("model-views-v1.json matches TS and Python stratum schema and values", () => {
  const setup = {
    pythonCaches: true as const,
    home: { "assets.yaml": ASSETS, "ledger.jsonl": STRATUM_LEDGER },
  };
  inBox(setup, (home, work, assetsPath) => {
    const env = environment(home, assetsPath);
    const actual = runLedgerCommand("history", ["--models", "--json"], {
      cwd: work,
      assetsPath,
      env,
    });
    assert.equal(actual.status, "handled");
    assert.equal(actual.exitCode, 0);
    assert.equal(actual.stderr, "");
    const expected = spawnSync("python3", ["-I", orch, "history", "--models", "--json"], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    assert.equal(expected.status, 0);
    assert.equal(expected.stderr, "");

    const got = JSON.parse(actual.stdout) as {
      as_of: string;
      strata: Array<{ n_eff: number; gate: Record<string, unknown> } & Record<string, unknown>>;
    } & Record<string, unknown>;
    const want = JSON.parse(expected.stdout) as {
      as_of: string;
      strata: Array<{ n_eff: number; gate: Record<string, unknown> } & Record<string, unknown>>;
    } & Record<string, unknown>;

    assert.deepEqual(Object.keys(got), contract.top_level_keys);
    assert.deepEqual(Object.keys(want), contract.top_level_keys);
    assert.ok(Number.isFinite(Date.parse(got.as_of)));
    assert.ok(Number.isFinite(Date.parse(want.as_of)));
    assert.equal(got.schema, contract.stratum_example.schema);
    assert.equal(got.global_e_value, contract.stratum_example.global_e_value);
    assert.deepEqual(got.empty_strata, contract.stratum_example.empty_strata);
    assert.deepEqual(got.events, contract.stratum_example.events);
    assert.equal(got.strata.length, 1);
    assert.equal(want.strata.length, 1);

    const gotStratum = got.strata[0];
    const wantStratum = want.strata[0];
    assert.ok(gotStratum !== undefined && wantStratum !== undefined);
    assert.deepEqual(Object.keys(gotStratum), contract.stratum_keys);
    assert.deepEqual(Object.keys(wantStratum), contract.stratum_keys);
    assert.deepEqual(Object.keys(gotStratum.gate), contract.gate_keys);
    assert.deepEqual(Object.keys(wantStratum.gate), contract.gate_keys);
    assert.ok(gotStratum.n_eff > 0 && Number.isFinite(gotStratum.n_eff));
    assert.ok(Math.abs(gotStratum.n_eff - wantStratum.n_eff) <= 1e-4);

    const { n_eff: _gn, ...gotRest } = gotStratum;
    const { n_eff: _wn, ...wantRest } = wantStratum;
    assert.deepEqual(gotRest, contract.stratum_example.stratum);
    assert.deepEqual(wantRest, contract.stratum_example.stratum);
  });
});

void test("model-views-v1.json matches TS and Python board --models summary format", () => {
  const setup = {
    pythonCaches: true as const,
    home: { "assets.yaml": ASSETS, "ledger.jsonl": STRATUM_LEDGER },
  };
  inBox(setup, (home, work, assetsPath) => {
    const env = environment(home, assetsPath);
    const actual = boardModels({ cwd: work, assetsPath, home, env });
    assert.equal(actual.kind, "handled");
    assert.equal(actual.exitCode, 0);
    const expected = spawnSync("python3", ["-I", orch, "board", "--models"], {
      cwd: work,
      env,
      encoding: "utf8",
    });
    assert.equal(expected.status, 0);
    assert.equal(actual.stdout, expected.stdout);
    const patterns = contract.board_models_summary.line_patterns.map((p) => pythonRegex(p));
    for (const outputLine of actual.stdout.trim().split("\n")) {
      assert.ok(
        patterns.some((re) => re.test(outputLine)),
        `unexpected board --models line: ${outputLine}`,
      );
    }
  });
});

void test("model-views-v1.json records row 2 deferred-stub metadata for #533", () => {
  assert.equal(contract.schema, 1);
  assert.equal(contract.row, 2);
  assert.equal(contract.status, "deferred-stub");
  assert.equal(contract.tracking_issue, "#533");
  assert.equal(contract.design_issues, "#533-#543");
  assert.equal(contract.deferred_until, "post-PR-5b");
  assert.equal(contract.constants.open_e, 10);
  assert.equal(contract.constants.open_n, 15);
  assert.deepEqual(contract.constants.scores, [1.0, 0.5, 0.0]);
  assert.ok(contract.model_events.includes("model-open"));
  assert.ok(contract.model_events.includes("model-rollback"));
  assert.ok(contract.model_events.includes("model-snapshot"));
  assert.ok(contract.model_events.includes("model-drift"));
  assert.ok(contract.top_level_keys.includes("strata"));
  assert.ok(contract.stratum_keys.includes("gate"));
  assert.ok(contract.gate_keys.includes("status"));
  assert.ok(contract.event_keys.includes("kind"));
});

void test("history --models emits honest #533 refusal with AO_ALLOW_PYTHON=0 and defers otherwise", () => {
  const withEvent =
    STRATUM_LEDGER + line({ ts: stamp(10), event: "model-open", model: "claude-opus-5-5" });
  const cases: { name: string; argv: string[]; ledger: string }[] = [
    { name: "--all", argv: ["--models", "--all"], ledger: STRATUM_LEDGER },
    { name: "model-open event", argv: ["--models"], ledger: withEvent },
    {
      name: "pinned --now with ledger",
      argv: ["--models", "--now", "2026-02-01T00:00:00Z"],
      ledger: STRATUM_LEDGER,
    },
  ];
  for (const c of cases) {
    inBox(
      { pythonCaches: true, home: { "assets.yaml": ASSETS, "ledger.jsonl": c.ledger } },
      (home, work, assetsPath) => {
        const env = environment(home, assetsPath);
        const refused = runLedgerCommand("history", c.argv, {
          cwd: work,
          assetsPath,
          env: { ...env, AO_ALLOW_PYTHON: "0" },
        });
        assert.equal(refused.status, "handled", c.name);
        assert.equal(refused.exitCode, 1, c.name);
        assert.ok(refused.stdout.includes("history --models"), c.name);
        assert.ok(refused.stdout.includes("#533"), c.name);
        assert.ok(refused.stdout.includes("post-PR-5b"), c.name);
        assert.ok(
          refused.stdout.includes(
            "action: use history --compare or history --calibration --check until #533 ports model views",
          ),
          c.name,
        );
        assert.equal(refused.stderr, "", c.name);

        const deferred = runLedgerCommand("history", c.argv, { cwd: work, assetsPath, env });
        assert.equal(deferred.status, "defer", c.name);
      },
    );
  }
});

void test("board --models emits honest #533 refusal with AO_ALLOW_PYTHON=0 and defers otherwise", () => {
  const withEvent =
    STRATUM_LEDGER + line({ ts: stamp(10), event: "model-open", model: "claude-opus-5-5" });
  const cases: { name: string; argv: string[]; ledger: string }[] = [
    { name: "lone with model-open event", argv: ["--models"], ledger: withEvent },
    { name: "--models --all", argv: ["--models", "--all"], ledger: STRATUM_LEDGER },
    { name: "--models --json", argv: ["--models", "--json"], ledger: STRATUM_LEDGER },
  ];
  for (const c of cases) {
    inBox(
      { pythonCaches: true, home: { "assets.yaml": ASSETS, "ledger.jsonl": c.ledger } },
      (home, work, assetsPath) => {
        const env = environment(home, assetsPath);
        const refused = runBoard(c.argv, {
          cwd: work,
          assetsPath,
          home,
          env: { ...env, AO_ALLOW_PYTHON: "0" },
        });
        assert.equal(refused.status, "handled", c.name);
        assert.equal(refused.exitCode, 1, c.name);
        assert.ok(refused.stdout.includes("board --models"), c.name);
        assert.ok(refused.stdout.includes("#533"), c.name);
        assert.ok(refused.stdout.includes("post-PR-5b"), c.name);
        assert.ok(
          refused.stdout.includes(
            "action: use history --compare or history --calibration --check until #533 ports model views",
          ),
          c.name,
        );
        assert.equal(refused.stderr, "", c.name);

        const deferred = runBoard(c.argv, { cwd: work, assetsPath, home, env });
        assert.equal(deferred.status, "defer", c.name);
      },
    );
  }
});

void test("board --models still defers on steering variables when AO_ALLOW_PYTHON=0", () => {
  inBox(
    { pythonCaches: true, home: { "assets.yaml": ASSETS, "ledger.jsonl": STRATUM_LEDGER } },
    (home, work, assetsPath) => {
      const env = environment(home, assetsPath);
      const res = runBoard(["--models"], {
        cwd: work,
        assetsPath,
        home,
        env: { ...env, AO_ALLOW_PYTHON: "0", AO_FOO: "1" },
      });
      assert.equal(res.status, "defer");
      assert.ok(res.reason.includes("steering variable"), res.reason);
    },
  );
});
