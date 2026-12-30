import assert from "node:assert/strict";
import test from "node:test";

import { clusterSignatures, formatAdvisories, type ClusterRow } from "./clusters.ts";

const SIG = "hold:land-check:stale-base";

function hit(
  overrides: {
    signature?: unknown;
    repo?: unknown;
    version?: unknown;
    n?: number;
    idempotency_key?: string;
  } = {},
): ClusterRow {
  const n = overrides.n ?? 1;
  const version = "version" in overrides ? overrides.version : "0.137.0";
  const row: Record<string, unknown> = {
    event: "friction",
    signature: "signature" in overrides ? overrides.signature : SIG,
    repo: "repo" in overrides ? overrides.repo : "app",
    ref: `PR-${n}`,
    run_id: `r${n}-${String(version)}`,
    ts: `2026-11-20T10:0${n}:00Z`,
    skill_version: version,
  };
  if (overrides.idempotency_key !== undefined) row.idempotency_key = overrides.idempotency_key;
  return row;
}

function selects(version: string, n: number): ClusterRow[] {
  return Array.from({ length: n }, (_, i) => ({
    event: "select",
    repo: "app",
    ref: `s-${version}-${i}`,
    ts: `2026-11-20T11:0${i}:00Z`,
    skill_version: version,
  }));
}

function advise(
  rows: readonly ClusterRow[],
  options: { limit?: number; minCount?: number } = {},
): string[] {
  return formatAdvisories(clusterSignatures(rows), options);
}

void test("replays count once by key or identity", () => {
  const rows = [
    hit({ idempotency_key: "k", n: 1 }),
    hit({ idempotency_key: "k", n: 2 }),
    hit({ n: 3 }),
    hit({ n: 3 }),
    hit({ n: 4 }),
  ];
  assert.equal(clusterSignatures(rows)[0]?.count, 3);
});

void test("repos sorted distinct and clusters ordered", () => {
  const rows = [
    hit({ repo: "zeta", n: 1 }),
    hit({ repo: "alpha", n: 2 }),
    hit({ repo: "alpha", n: 3 }),
    hit({ signature: "hold:land-check:checks-pending", repo: "alpha", n: 4 }),
    hit({ repo: "unknown", n: 5 }),
  ];
  const [first, second] = clusterSignatures(rows);
  assert.equal(first?.signature, SIG);
  assert.equal(first.count, 4);
  assert.deepEqual(first.repos, ["alpha", "zeta"]);
  assert.equal(second?.signature, "hold:land-check:checks-pending");
  assert.equal(clusterSignatures(rows, { repo: "zeta" })[0]?.count, 1);
});

void test("invalid signatures and unversioned rows are ignored", () => {
  const rows: ClusterRow[] = [
    hit({ signature: "Not A Signature" }),
    hit({ signature: "\x1b[31m:a:b" }),
    { event: "friction", signature: 7 },
    hit({ version: "unknown", n: 2 }),
    hit({ version: null, n: 3 }),
    { event: "gate", gate: "x", reason: "y" },
  ];
  const found = clusterSignatures(rows);
  assert.deepEqual(
    found.map((item) => item.count),
    [2],
  );
  assert.deepEqual(found[0]?.by_version, {});
});

void test("versions compare numerically", () => {
  const versions = ["0.10.0", "0.9.0", "0.137.0"];
  const rows = [
    ...versions.map((version, i) => hit({ version, n: i + 1 })),
    ...["0.9.0", "0.10.0", "0.137.0"].flatMap((version) => selects(version, 3)),
  ];
  const [first] = clusterSignatures(rows);
  assert.deepEqual(Object.keys(first?.by_version ?? {}), ["0.9.0", "0.10.0", "0.137.0"]);
  assert.deepEqual(first?.compare, [
    [0, 10, 0],
    [0, 137, 0],
  ]);
});

void test("trend classes", () => {
  const trend = (before: number, after: number, samples = 3) => {
    const rows = [
      ...Array.from({ length: before }, (_, i) => hit({ version: "0.136.0", n: i + 1 })),
      ...Array.from({ length: after }, (_, i) => hit({ version: "0.137.0", n: i + 1 })),
      ...selects("0.136.0", samples),
      ...selects("0.137.0", samples),
    ];
    return clusterSignatures(rows, { minSamples: 3 })[0]?.trend;
  };
  assert.equal(trend(3, 1), "improved");
  assert.equal(trend(1, 3), "regressed");
  assert.equal(trend(2, 2), "unchanged");
  assert.equal(trend(0, 1), "regressed");
  assert.equal(trend(1, 1, 2), "insufficient");
  assert.equal(clusterSignatures([hit(), ...selects("0.137.0", 5)])[0]?.trend, "insufficient");
  assert.equal(
    clusterSignatures([hit(), ...selects("0.136.0", 5), ...selects("0.137.0", 1)])[0]?.trend,
    "insufficient",
  );
});

void test("input is not mutated", () => {
  const rows = [hit({ n: 1 }), hit({ n: 2 }), ...selects("0.137.0", 3)];
  const before = structuredClone(rows);
  clusterSignatures(rows);
  assert.deepEqual(rows, before);
});

void test("quiet below threshold and capped", () => {
  assert.deepEqual(advise([]), []);
  assert.deepEqual(advise([hit()]), []);
  const rows = [0, 1, 2, 3].flatMap((k) =>
    [1, 2].map((n) => hit({ signature: `hold:land-check:r${k}`, n })),
  );
  const lines = advise(rows);
  assert.equal(lines.length, 4);
  assert.equal(lines.at(-1), "advisory: 1 more recurring signature(s) not shown");
});

void test("line shape and sanitized repo", () => {
  const rows = [
    hit({ repo: "a\x1b[31m", n: 1 }),
    hit({ repo: "b", n: 2 }),
    ...selects("0.136.0", 3),
    ...selects("0.137.0", 3),
  ];
  const lines = advise(rows);
  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    `advisory: signature ${SIG}: 2 deduplicated hit(s) across 1 repo(s); regressed 0.136.0 -> 0.137.0`,
  );
  assert.ok(!lines[0].includes("\x1b"));
});
