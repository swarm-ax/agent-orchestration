// Pure TS parity tests for BettingSREDetector and PageCUSUM (test_orch_sequential.py Row 14).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BettingSREDetector,
  PageCUSUM,
  type BettingSREDetectorDict,
  type DetectorTimestamp,
  type PageCUSUMDict,
} from "./betting-detector.ts";

type Contract = {
  tolerance: number;
  page_cusum: {
    cases: {
      id: string;
      input: { arms: number; steps: { ts: string | number; log_factors: number[] }[] };
      expected: {
        change_point: DetectorTimestamp;
        max_cusum: number;
        checkpoint?: PageCUSUMDict;
      };
    }[];
  };
  betting_sr_edetector: {
    cases: {
      id: string;
      input: {
        theta0: number;
        fractions: number[];
        threshold: number;
        steps: [number, string | number][];
      };
      expected: {
        n: number;
        stat: number;
        triggered: boolean;
        change_point: DetectorTimestamp;
        checkpoint: BettingSREDetectorDict;
      };
    }[];
  };
};

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const contract = JSON.parse(
  readFileSync(join(repoRoot, "engine/contracts/sequential-v1.json"), "utf8"),
) as Contract;
const TOL = contract.tolerance;

function assertClose(actual: number, expected: number, label: string): void {
  if (!Number.isFinite(expected)) {
    assert.equal(actual, expected, label);
    return;
  }
  const scale = Math.max(1, Math.abs(expected));
  assert.ok(
    Math.abs(actual - expected) <= TOL * scale,
    `${label}: got ${actual}, want ${expected}`,
  );
}

function assertCheckpointClose(actual: unknown, expected: unknown, label: string): void {
  if (typeof expected === "number") {
    assert.equal(typeof actual, "number", label);
    assertClose(actual as number, expected, label);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), label);
    assert.equal(actual.length, expected.length, label);
    for (let i = 0; i < expected.length; i += 1)
      assertCheckpointClose(actual[i], expected[i], `${label}[${i}]`);
    return;
  }
  if (expected !== null && typeof expected === "object") {
    assert.ok(actual !== null && typeof actual === "object" && !Array.isArray(actual), label);
    const actualRec = actual as Record<string, unknown>;
    const expectedRec = expected as Record<string, unknown>;
    assert.deepEqual(Object.keys(actualRec).toSorted(), Object.keys(expectedRec).toSorted(), label);
    for (const key of Object.keys(expectedRec))
      assertCheckpointClose(actualRec[key], expectedRec[key], `${label}.${key}`);
    return;
  }
  assert.equal(actual, expected, label);
}

function makeRng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 48271) % 2147483647;
    return s / 2147483647;
  };
}

function bruteForceArgmax(
  armsLogs: readonly (readonly number[])[],
  preferLaterOnTie = false,
): { bestSum: number; bestK: number | null } {
  let bestSum = Number.NEGATIVE_INFINITY;
  let bestK: number | null = null;
  for (const armLogs of armsLogs) {
    for (let k = 1; k <= armLogs.length; k += 1) {
      let sum = 0;
      for (let i = k - 1; i < armLogs.length; i += 1) sum += armLogs[i] ?? 0;
      if (preferLaterOnTie ? sum >= bestSum : sum > bestSum) {
        bestSum = sum;
        bestK = k;
      }
    }
  }
  return { bestSum, bestK };
}

void test("contract checkpoints match full shape and resume identically after extra update", () => {
  for (const vector of contract.page_cusum.cases) {
    if (vector.expected.checkpoint === undefined) continue;
    const pc = new PageCUSUM(vector.input.arms);
    for (const step of vector.input.steps) pc.update(step.log_factors, step.ts);
    assertCheckpointClose(pc.toDict(), vector.expected.checkpoint, vector.id);
    const resumed = PageCUSUM.fromDict(
      JSON.parse(JSON.stringify(vector.expected.checkpoint)) as PageCUSUMDict,
    );
    const extra = Array.from({ length: pc.arms }, (): number => 0.2);
    pc.update(extra, "2026-01-06T00:00:00Z");
    resumed.update(extra, "2026-01-06T00:00:00Z");
    assertCheckpointClose(resumed.toDict(), pc.toDict(), `${vector.id}.resume`);
  }

  for (const vector of contract.betting_sr_edetector.cases) {
    const { theta0, fractions, threshold, steps } = vector.input;
    const det = new BettingSREDetector(theta0, fractions, threshold);
    for (const [z, ts] of steps) det.update(z, ts);
    assertCheckpointClose(det.toDict(), vector.expected.checkpoint, vector.id);
    const resumed = BettingSREDetector.fromDict(
      JSON.parse(JSON.stringify(vector.expected.checkpoint)) as BettingSREDetectorDict,
    );
    det.update(1.0, "post");
    resumed.update(1.0, "post");
    assertCheckpointClose(resumed.toDict(), det.toDict(), `${vector.id}.resume`);
  }
});

void test("bit-exact JSON checkpoint round-trip after 1, 10, and 100 steps", () => {
  const rand = makeRng(20260533);
  const cusumRows = Array.from({ length: 100 }, (_row, i): [number[], string] => [
    [rand() * 0.8 - 0.4, rand() * 0.8 - 0.4, rand() * 0.8 - 0.4],
    `t-${i}`,
  ]);
  const srChoices = [0.0, 0.5, 1.0];
  const srRows = Array.from({ length: 100 }, (_row, i): [number, string] => [
    srChoices[Math.floor(rand() * 3)] ?? 0,
    `s-${i}`,
  ]);

  for (const split of [1, 10, 100]) {
    const cusumFull = new PageCUSUM(3);
    let cusumInc = new PageCUSUM(3);
    const srFull = new BettingSREDetector(0.25);
    let srInc = new BettingSREDetector(0.25);

    for (let i = 0; i < 100; i += 1) {
      const [lf, cusumTs] = cusumRows[i] as [number[], string];
      const [z, srTs] = srRows[i] as [number, string];
      cusumFull.update(lf, cusumTs);
      srFull.update(z, srTs);

      if (i === split) {
        cusumInc = PageCUSUM.fromDict(
          JSON.parse(JSON.stringify(cusumInc.toDict())) as PageCUSUMDict,
        );
        srInc = BettingSREDetector.fromDict(
          JSON.parse(JSON.stringify(srInc.toDict())) as BettingSREDetectorDict,
        );
      }

      cusumInc.update(lf, cusumTs);
      srInc.update(z, srTs);
    }

    if (split === 100) {
      cusumInc = PageCUSUM.fromDict(JSON.parse(JSON.stringify(cusumInc.toDict())) as PageCUSUMDict);
      srInc = BettingSREDetector.fromDict(
        JSON.parse(JSON.stringify(srInc.toDict())) as BettingSREDetectorDict,
      );
    }

    assert.deepEqual(cusumInc.toDict(), cusumFull.toDict());
    assert.equal(cusumInc.changePoint(), cusumFull.changePoint());
    assert.deepEqual(srInc.toDict(), srFull.toDict());
    assert.deepEqual([srInc.stat, srInc.changePoint], [srFull.stat, srFull.changePoint]);
  }
});

void test("BettingSREDetector profile MLE over dip, reset, and all-negative exact argmax", () => {
  const dipZs = [
    ...Array.from({ length: 17 }, (): number => 1.0),
    ...Array.from({ length: 7 }, (): number => 0.0),
    ...Array.from({ length: 12 }, (): number => 1.0),
  ];
  const dipDet = new BettingSREDetector(0.5, undefined, 200.0);
  const dipLogs = dipDet.etas.map((): number[] => []);
  dipZs.forEach((z, idx) => {
    dipDet.update(z, idx + 1);
    dipDet.etas.forEach((eta, j) => {
      dipLogs[j]?.push(Math.log1p(eta * (z - 0.5)));
    });
  });
  assert.equal(dipDet.triggered, true);
  assert.ok(Math.abs(dipDet.stat - 2607.9119747387113) < 1e-9, `got ${dipDet.stat}`);
  const dipBest = bruteForceArgmax(dipLogs);
  assert.equal(dipBest.bestK, 1);
  assert.equal(dipDet.changePoint, dipBest.bestK);
  dipDet.reset();
  assert.deepEqual(
    [dipDet.n, dipDet.stat, dipDet.triggered, dipDet.changePoint],
    [0, 0, false, null],
  );

  const negZs = Array.from({ length: 254 }, (): number => 0.0);
  const negDet = new BettingSREDetector(0.001, undefined, 200.0);
  const negLogs = negDet.etas.map((): number[] => []);
  negZs.forEach((z, idx) => {
    negDet.update(z, idx + 1);
    negDet.etas.forEach((eta, j) => {
      negLogs[j]?.push(Math.log1p(eta * (z - 0.001)));
    });
  });
  assert.equal(negDet.triggered, true);
  assert.ok(negDet.stat > 200.0);
  const negBest = bruteForceArgmax(negLogs);
  assert.equal(negBest.bestK, 254);
  assert.equal(negDet.changePoint, 254);
});

void test("PageCUSUM exact argmax matches brute-force suffix sums across 30 sequences", () => {
  const rand = makeRng(53304);
  for (let trial = 0; trial < 30; trial += 1) {
    const logs = Array.from({ length: 35 }, (): number => rand() * 2 - 1);
    const pc = new PageCUSUM(1);
    logs.forEach((lf, idx) => pc.update([lf], idx + 1));
    const { bestSum, bestK } = bruteForceArgmax([logs], true);
    if (bestSum > 0) {
      assert.ok(Math.abs((pc.cusumLogs[0] ?? 0) - bestSum) < 1e-12);
      assert.equal(pc.changePoint(), bestK);
    } else {
      assert.equal(pc.changePoint(), null);
    }
  }
});

void test("empty states, ties, reset, and invalid timestamp/arm validation", () => {
  const emptyPc = new PageCUSUM();
  assert.equal(emptyPc.changePoint(), null);
  assert.equal(emptyPc.maxCusum, 0);

  const emptyDet = new BettingSREDetector(0.1);
  assert.deepEqual([emptyDet.stat, emptyDet.triggered, emptyDet.changePoint], [0, false, null]);

  const pc = new PageCUSUM(2);
  pc.update([0.5, 0.2], "t1");
  pc.update([-0.5, 0.3], "t2");
  pc.update([0.4, -0.1], "t3");
  assert.deepEqual(pc.startTs, ["t3", "t1"]);
  assert.equal(pc.changePoint(), "t3");
  pc.reset();
  assert.deepEqual(
    [pc.cusumLogs, pc.startTs, pc.changePoint(), pc.maxCusum],
    [[0, 0], [null, null], null, 0],
  );

  pc.update([0.4, 0.4], "a");
  assert.equal(pc.changePoint(), "a");
  const pcSnap = pc.toDict();
  const badTimestamps: unknown[] = [
    ["t", 1],
    { t: 1 },
    true,
    false,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  for (const badTs of badTimestamps) {
    assert.throws(() => pc.update([0.1, 0.1], badTs as DetectorTimestamp));
    assert.deepEqual(pc.toDict(), pcSnap);
    assert.throws(() =>
      PageCUSUM.fromDict({
        arms: 2,
        cusum_logs: [0.1, 0.1],
        start_ts: [badTs as DetectorTimestamp, null],
      }),
    );
  }

  const det = new BettingSREDetector(0.2);
  det.update(0.5, "ok");
  const detSnap = det.toDict();
  assert.throws(() => det.update(0.5, ["bad", 1] as unknown as DetectorTimestamp));
  assert.deepEqual(det.toDict(), detSnap);

  assert.throws(() => new PageCUSUM(0));
  assert.throws(() => new PageCUSUM(2).update([0.1], "t1"));
});
