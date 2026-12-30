// Differential tests for short review-only refs (`PR-N`, `#N`) on land-check (Lane 5 Measure A).
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { appendRow, cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const NOW = "2026-11-20T21:00:00Z";

function stableRows(path: string): Record<string, unknown>[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const {
        ts: _ts,
        idempotency_key: _key,
        ...rest
      } = JSON.parse(line) as Record<string, unknown>;
      return rest;
    });
}

function setup(t: TestContext, policy = "## Orchestration\n- Repo-name: demo\n") {
  const fx = makeRepoFixture(policy);
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  return fx;
}

void test("short review-only refs match Python byte-for-byte including ref_shadow and retro advisory", (t) => {
  const fx = setup(t, "## Orchestration\n- Repo-name: demo\n- Review-signal: none\n");
  const py = join(fx.dir, "state/py-retro.jsonl");
  const ts = join(fx.dir, "state/ts-retro.jsonl");
  const friction = {
    event: "friction",
    repo: "demo",
    severity: "P3",
    note: "n",
    ts: "2026-11-20T20:00:00Z",
  };
  for (const ledger of [py, ts]) for (let i = 0; i < 3; i++) appendRow(ledger, friction);
  const args = [
    "--repo",
    fx.repo,
    "--repo-name",
    "demo",
    "--ref",
    "PR-1",
    "--risk",
    "low",
    "--assets",
    fx.assets,
    "--now",
    NOW,
  ];
  const env = { ...fx.env, AO_ALLOW_PYTHON: "0", AO_NO_DAEMON: "1" };
  const expected = runPy([...args, "--ledger", py], fx.repo, env);
  assert.equal(expected.exitCode, 0, JSON.stringify(expected));
  assert.ok(expected.stdout.includes("advisory: retro due for demo"), expected.stdout);
  const actual = landCheckCmd([...args, "--ledger", ts], { cwd: fx.repo, env });
  assert.deepEqual(actual, {
    status: "handled",
    ...expected,
    stdout: expected.stdout.replaceAll(py, ts),
  });
  assert.deepEqual(stableRows(ts), stableRows(py));
});

void test("short refs match Python across empty, clean, blocking, and ref_identity histories", (t) => {
  const prId = (ref: string) => ({
    version: 1,
    kind: "local",
    namespace: "demo",
    local_id: ref,
    external: "unverified",
  });
  const unverifiedId = (itemId: string) => ({
    version: 1,
    kind: "unverified",
    item_kind: "unknown",
    item_id: itemId,
    claim: "",
  });

  const scenarios: readonly {
    readonly name: string;
    readonly ref: string;
    readonly wantRc: number;
    readonly rows: (base: string, head: string) => Record<string, unknown>[];
  }[] = [
    { name: "PR-17 empty ledger", ref: "PR-17", wantRc: 3, rows: () => [] },
    {
      name: "PR-17 clean legacy row prints advisory",
      ref: "PR-17",
      wantRc: 0,
      rows: (b, h) => [cleanRow("PR-17", b, h, "r1")],
    },
    {
      name: "PR-17 clean row with own ref_identity suppresses repeated advisory",
      ref: "PR-17",
      wantRc: 0,
      rows: (b, h) => [{ ...cleanRow("PR-17", b, h, "r1"), ref_identity: prId("PR-17") }],
    },
    {
      name: "PR-17 blocking row with own ref_identity records ref_shadow without advisory",
      ref: "PR-17",
      wantRc: 3,
      rows: (b, h) => [
        { ...cleanRow("PR-17", b, h, "r1"), result: "blocking", ref_identity: prId("PR-17") },
      ],
    },
    {
      name: "#17 clean row with unverified ref_identity prints advisory",
      ref: "#17",
      wantRc: 0,
      rows: (b, h) => [{ ...cleanRow("#17", b, h, "r1"), ref_identity: unverifiedId("17") }],
    },
    {
      name: "#17 blocking legacy row prints advisory and records ref_shadow",
      ref: "#17",
      wantRc: 3,
      rows: (b, h) => [{ ...cleanRow("#17", b, h, "r1"), result: "blocking" }],
    },
  ];

  for (const [idx, s] of scenarios.entries()) {
    const fx = setup(t);
    const py = join(fx.dir, `state/py-${idx}.jsonl`);
    const ts = join(fx.dir, `state/ts-${idx}.jsonl`);
    for (const row of s.rows(fx.base, fx.head)) {
      appendRow(py, row);
      appendRow(ts, row);
    }
    const args = [
      "--repo",
      fx.repo,
      "--repo-name",
      "demo",
      "--ref",
      s.ref,
      "--risk",
      "low",
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
      "--now",
      NOW,
    ];
    const env = { ...fx.env, AO_ALLOW_PYTHON: "0", AO_NO_DAEMON: "1" };
    const expected = runPy([...args, "--ledger", py], fx.repo, env);
    assert.equal(expected.exitCode, s.wantRc, `${s.name}: ${JSON.stringify(expected)}`);
    const actual = landCheckCmd([...args, "--ledger", ts], { cwd: fx.repo, env });
    assert.deepEqual(
      actual,
      {
        status: "handled",
        ...expected,
        stdout: expected.stdout.replaceAll(py, ts),
      },
      s.name,
    );
    assert.deepEqual(stableRows(ts), stableRows(py), s.name);
  }
});

void test("short refs defer cleanly on high-risk cross_family_high_risk and cap-reached clean rounds", (t) => {
  const fx = setup(t);
  writeFileSync(fx.assets, "preferences:\n  review:\n    cross_family_high_risk: true\n");
  const ledger = join(fx.dir, "state/hi.jsonl");
  appendRow(ledger, cleanRow("PR-17", fx.base, fx.head, "r1"));
  const before = readFileSync(ledger);
  const env = { ...fx.env, AO_ALLOW_PYTHON: "0", AO_NO_DAEMON: "1" };
  const hiRes = landCheckCmd(
    [
      "--repo",
      fx.repo,
      "--repo-name",
      "demo",
      "--ref",
      "PR-17",
      "--risk",
      "high",
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--assets",
      fx.assets,
      "--ledger",
      ledger,
      "--now",
      NOW,
    ],
    { cwd: fx.repo, env },
  );
  assert.deepEqual(hiRes, { status: "defer", reason: "short ref high-risk" });
  assert.deepEqual(readFileSync(ledger), before);
});

void test("consecutive land-check --plan calls in one process each emit the short-ref advisory", (t) => {
  const fx = setup(t);
  const ledger = join(fx.dir, "state/plan.jsonl");
  appendRow(ledger, cleanRow("PR-17", fx.base, fx.head, "r1"));
  const before = readFileSync(ledger);
  const args = [
    "--plan",
    "--repo",
    fx.repo,
    "--repo-name",
    "demo",
    "--ref",
    "PR-17",
    "--risk",
    "low",
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--assets",
    fx.assets,
    "--ledger",
    ledger,
    "--now",
    NOW,
  ];
  const env = { ...fx.env, AO_ALLOW_PYTHON: "0", AO_NO_DAEMON: "1" };
  const expected = runPy(args, fx.repo, env);
  assert.equal(expected.exitCode, 0, JSON.stringify(expected));
  assert.ok(
    expected.stdout.includes("advisory: PR-17 (checkout) current=same shadow=unresolved"),
    expected.stdout,
  );
  for (const call of [1, 2]) {
    const actual = landCheckCmd(args, { cwd: fx.repo, env });
    assert.deepEqual(actual, { status: "handled", ...expected }, `plan call #${call}`);
  }
  assert.deepEqual(readFileSync(ledger), before);
});
