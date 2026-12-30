import assert from "node:assert/strict";
import test from "node:test";

import {
  calibrationDataset,
  calibrationFit,
  calibrationSettings,
  calibrateRanking,
  quality,
  stampOf,
  type Candidate,
  type Dataset,
  type Row,
  type Sample,
} from "../outcomes/entry.ts";
import { Evidence } from "../outcomes/fit.ts";
import { asYaml } from "../outcomes/synthetic.test.ts";
import { pythonRegex } from "../parity/regex.ts";
import { checkCalibration } from "./history-calibration-check.ts";
import { strictFolds } from "./history-fold.ts";

const DAY = 86_400_000_000;
const NOW = Date.parse("2026-12-12T12:00:00Z") * 1000;
const models = ["model-a", "model-b"];
const catalog = asYaml({
  models: [
    { id: "model-a", cost: "flat" },
    { id: "model-b", cost: "flat", replaces: "model-a", prior_epoch: "2026-12-12" },
  ],
});
const canonical = (name: string | null): string | null => name;
const aliases = new Map<string, string>();
const options = { aliases, canonical, now: NOW, continuationHours: 24 };
function inputs(weight = 0.5, halfLife = 30) {
  const settings = calibrationSettings(
    asYaml({
      preferences: {
        selection: {
          calibration: "advisory",
          calibration_unreviewed_ok_weight: weight,
          calibration_half_life_days: halfLife,
        },
      },
    }),
  );
  return {
    settings,
    catalog,
    canonical,
    aliases,
    ledger: undefined,
    pool: (s: string) => s,
    pacingMargin: 0.5,
  };
}
const date = (us: number): string => new Date(us / 1000).toISOString();
function dataset(rows: Row[], weight = 0.5): Dataset {
  return calibrationDataset(rows, options, weight);
}
function bruteFit(data: ReturnType<typeof inputs>, set: Dataset, stamp: number) {
  const prefix: Dataset = {
    samples: set.samples
      .filter(([sample]) => sample.observed < stamp)
      .map(([sample, revert]) => [sample, revert !== null && revert < stamp ? revert : null]),
    snapshots: set.snapshots.filter(([at]) => at < stamp),
  };
  return calibrationFit(prefix, data.catalog, data.settings, stamp);
}
function compareFit(
  actual: ReturnType<typeof strictFolds> extends (s: number) => infer F ? F : never,
  expected: ReturnType<typeof calibrationFit>,
) {
  assert.equal(actual.covered, expected.covered);
  assert.deepEqual(
    [...actual.discounts].filter(([, n]) => n).sort(([a], [b]) => a.localeCompare(b)),
    [...expected.discounts].filter(([, n]) => n).sort(([a], [b]) => a.localeCompare(b)),
  );
  for (const model of models)
    for (const effort of ["low", "high"])
      for (const tier of [
        ...["trivial", "standard", "hard"].flatMap((complexity) =>
          ["low", "medium", "high"].map((risk) => [complexity, risk] as const),
        ),
        ["complex", "low"] as const,
      ]) {
        const a = actual.estimate(model, effort, tier),
          b = expected.estimate(model, effort, tier);
        assert.equal(a.n, b.n);
        assert.equal(a.lineageFrom, b.lineageFrom);
        for (const [x, y] of [
          [a.weight, b.weight],
          [a.score, b.score],
          ...a.raw.map((v, i) => [v, b.raw[i]]),
          ...a.rates.map((v, i) => [v, b.rates[i]]),
          ...a.baseline.map((v, i) => [v, b.baseline[i]]),
          ...a.secondary.map((v, i) => [v, b.secondary[i]]),
        ])
          assert.ok(
            Math.abs((x as number) - (y as number)) <= 1e-12 * Math.max(1, Math.abs(y as number)),
            `${model} ${effort} ${tier.join("/")}: ${String(x)} != ${String(y)}`,
          );
      }
  const concrete = actual as ReturnType<typeof calibrationFit>;
  assert.equal(concrete.totalItems, expected.totalItems);
  assert.equal(concrete.knownItems, expected.knownItems);
  assert.deepEqual(concrete.coverage, expected.coverage);
}
function rowsFor(seed: number, count: number): Row[] {
  let state = seed;
  const rand = (n: number) => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const rows: Row[] = [];
  for (let i = 0; i < count; i++) {
    const stamp = NOW - (count + 20 - (i - (i % 4 === 1 ? 1 : 0))) * 600_000_000;
    const model = models[rand(2)] as string;
    const common = {
      ts: date(stamp),
      repo: "example",
      ref: `item-${i}`,
      provider: model === models[0] ? "first" : "second",
      model,
      effort: rand(2) ? "low" : "high",
      complexity: ["trivial", "standard", "hard"][rand(3)],
      risk: ["low", "medium", "high"][rand(3)],
    };
    rows.push({
      ...common,
      event: "select",
      executed_model: `${model}-${i < count / 2 ? "20261101" : "20261201"}`,
      verified: true,
    });
    if (rand(3) === 0)
      rows.push({
        ...common,
        event: "review-round",
        run_id: `review-${i}`,
        implementer: model,
        result: rand(2) ? "clean" : "findings",
      });
    rows.push({ ...common, event: "complete", outcome: rand(3) ? "ok" : "rework" });
    if (rand(8) === 0)
      rows.push({
        ts: date(stamp + 1_200_000_000),
        repo: "example",
        ref: common.ref,
        event: "revert",
      });
  }
  return rows;
}
function checkFolds(rows: Row[], weight = 0.5, halfLife = 30, extra: number[] = []) {
  const data = inputs(weight, halfLife),
    set = dataset(rows, weight),
    fold = strictFolds(data, set);
  const stamps = [
    ...new Set([
      ...set.samples.flatMap(([s, r]) => [
        s.started,
        s.observed,
        ...(r === null ? [] : [r, r + 1]),
      ]),
      ...set.snapshots.flatMap(([t]) => [t, t + 1]),
      ...extra,
      NOW,
    ]),
  ].sort((a, b) => a - b);
  for (const stamp of stamps) compareFit(fold(stamp), bruteFit(data, set, stamp));
  return { fold, set, data };
}
function receipt(stamp: number, missing = false): Row {
  const names = ["first:model-a@low", "second:model-b@high"];
  return {
    event: "select-receipt",
    ts: date(stamp),
    role: "implementer",
    complexity: "standard",
    risk: "low",
    rung: names[0],
    ...(missing
      ? {}
      : {
          candidates: names,
          score_breakdown: Object.fromEntries(
            names.map((name, i) => [
              name,
              {
                calibration_replay: {
                  hard: [0, 0, 0, 0, 0, 2],
                  tail: i,
                  pacing: 0,
                  emergency: false,
                },
              },
            ]),
          ),
        }),
  };
}
function scoreSamples(set: Dataset, fitAt: (stamp: number) => ReturnType<typeof calibrationFit>) {
  let n = 0,
    weight = 0,
    brier = 0,
    baseBrier = 0,
    loss = 0,
    baseLoss = 0;
  const rungs = new Set<string>();
  for (const [original, revert] of set.samples.toSorted(([a], [b]) => a.started - b.started)) {
    if (
      ![original.model, original.effort, original.complexity, original.risk].every(Boolean) ||
      (original.state === null && revert === null)
    )
      continue;
    const sample: Sample =
      revert === null ? original : { ...original, state: 2, weightFactor: 1, softValue: null };
    const fit = fitAt(sample.started),
      estimate = fit.estimate(sample.model ?? "", sample.effort ?? "", [
        sample.complexity,
        sample.risk,
      ]);
    const base = quality(estimate.baseline),
      score = fit.covered ? estimate.score : base;
    const actual = sample.softValue ?? [1, 0.5, 0][sample.state ?? 0] ?? 0;
    const log = (p: number) => {
      const bounded = Math.max(1e-9, Math.min(1 - 1e-9, p));
      return -actual * Math.log(bounded) - (1 - actual) * Math.log(1 - bounded);
    };
    n++;
    weight += sample.weightFactor;
    rungs.add(`${sample.model}@${sample.effort}`);
    brier += sample.weightFactor * (actual - score) ** 2;
    baseBrier += sample.weightFactor * (actual - base) ** 2;
    loss += sample.weightFactor * log(score);
    baseLoss += sample.weightFactor * log(base);
  }
  return { n, weight, brier, baseBrier, loss, baseLoss, rungs };
}
function reference(data: ReturnType<typeof inputs>, set: Dataset, rows: Row[]) {
  const fitAt = (stamp: number) => {
    const prefix = rows.filter((row) => {
      const at = stampOf(row.ts);
      return at !== undefined && at < stamp;
    });
    const prior = calibrationDataset(
      prefix,
      { ...options, now: stamp },
      data.settings.unreviewedOkWeight,
    );
    return calibrationFit(prior, data.catalog, data.settings, stamp);
  };
  const { n, weight, brier, baseBrier, loss, baseLoss, rungs } = scoreSamples(set, fitAt);
  let flips = 0,
    decisions = 0,
    skipped = 0;
  for (const row of rows.filter((r) => r.event === "select-receipt")) {
    if (!Array.isArray(row.candidates)) {
      skipped++;
      continue;
    }
    const offers = (row.candidates as string[]).map((rung, i) => ({
      rung,
      pair: i ? "second:model-b" : "first:model-a",
      provider: i ? "second" : "first",
      pool: i ? "second" : "first",
      id: models[i] ?? "",
      effort: i ? "high" : "low",
      key: [0, 0, 0, 0, 0, 0, i],
      emergency: false,
      surplus: 0,
    })) satisfies (Candidate & { rung: string })[];
    const ranked = calibrateRanking(
      offers,
      fitAt(stampOf(row.ts) ?? 0),
      {
        complexity: "standard",
        risk: "low",
        pacingMargin: data.pacingMargin,
        settings: data.settings,
      },
      true,
    ).rows;
    flips += Number(ranked[0]?.rung !== offers[0]?.rung);
    decisions++;
  }
  const line = weight
    ? `walk-forward: ${n} predictions; Brier ${(brier / weight).toFixed(4)} vs ${(baseBrier / weight).toFixed(4)}; log-loss ${(loss / weight).toFixed(4)} vs ${(baseLoss / weight).toFixed(4)}`
    : "walk-forward: 0 predictions; Brier n/a; log-loss n/a";
  const rate = decisions ? flips / decisions : 0;
  const ready =
    n >= 30 &&
    rungs.size >= 2 &&
    calibrationFit(set, data.catalog, data.settings, NOW).covered &&
    baseBrier / weight - brier / weight >= 0.005 &&
    loss < baseLoss &&
    rate > 0 &&
    rate <= 0.4;
  return {
    status: "handled",
    exitCode: 0,
    stderr: "",
    stdout:
      [
        line,
        `flip rate: ${decisions ? `${(rate * 100).toFixed(1)}% (${flips}/${decisions})` : "n/a"}; ${skipped} receipt(s) without replay inputs; invariant violations: 0`,
        `ok: calibration walk-forward check; evidence gates ${ready ? "passed" : "pending"}`,
      ].join("\n") + "\n",
  };
}
function actualReport(rows: Row[], weight = 0.5) {
  const data = inputs(weight),
    set = dataset(rows, weight);
  return {
    data,
    set,
    result: checkCalibration(
      data,
      set,
      rows,
      NOW,
      calibrationFit(set, data.catalog, data.settings, NOW).covered,
      [],
    ),
  };
}

void test("empty ledger fold and report match a batch refit", () => {
  checkFolds([]);
  const { data, set, result } = actualReport([]);
  assert.deepEqual(result, reference(data, set, []));
});
void test("seeded incremental folds match batch fits at observations, reverts and boundaries", () => {
  for (const seed of [1, 7, 42, 99])
    for (const weight of [0, 0.5, 1])
      checkFolds(rowsFor(seed, 90), weight, 30, [Date.parse("2026-12-12T00:00:00Z") * 1000]);
});
void test("unqualified and unknown reverts, reanchors and backwards timestamps", () => {
  const start = NOW - 200 * DAY;
  const make = (day: number, ref: string, event: string, extra: Row = {}): Row => ({
    ts: date(start + day * DAY),
    repo: "example",
    ref,
    event,
    ...extra,
  });
  const base = {
    provider: "first",
    model: models[0],
    effort: "low",
    complexity: "standard",
    risk: "high",
    outcome: "ok",
  };
  const rows = [
    make(0, "u1", "complete", base),
    make(1, "u1", "revert"),
    make(2, "u2", "complete", { ...base, complexity: undefined, risk: undefined }),
    make(3, "u2", "revert"),
    make(150, "u3", "complete", { ...base, risk: "low" }),
    make(180, "u4", "complete", { ...base, model: models[1], outcome: "rework" }),
    make(190, "u3", "revert"),
  ];
  const { fold } = checkFolds(
    rows,
    0,
    0.25,
    [0, 1, 2, 3, 4, 100, 151, 181, 190, 191, 200].map((day) => start + day * DAY),
  );
  assert.throws(() => fold(start), {
    message: "IncrementalFold.advance requires non-decreasing timestamps",
  });
  assert.doesNotThrow(() => fold(NOW));
});
void test("lineage, snapshot changes and prior epoch boundaries match batch fits", () => {
  const start = NOW - 10 * DAY;
  const rows = [0, 1, 3, 5, 7].flatMap((day, i) => {
    const model = models[i === 1 || i === 2 ? 1 : 0];
    const common = {
      ts: date(start + day * DAY),
      repo: "example",
      ref: `epoch-${i}`,
      provider: model === models[0] ? "first" : "second",
      model,
      effort: "low",
      complexity: "standard",
      risk: "low",
    };
    return [
      {
        ...common,
        event: "select",
        executed_model: `${model}-202612${String(1 + day).padStart(2, "0")}`,
        verified: true,
      },
      { ...common, event: "complete", outcome: i === 2 ? "rework" : "ok" },
    ];
  });
  checkFolds(
    rows,
    0.5,
    30,
    Array.from({ length: 11 }, (_, day) => start + day * DAY),
  );
});
void test("seeded walk-forward reports match a quadratic refit", () => {
  for (const seed of [3, 19, 101])
    for (const weight of [0, 0.5]) {
      const rows = rowsFor(seed, 60),
        { data, set, result } = actualReport(rows, weight);
      assert.deepEqual(result, reference(data, set, rows));
    }
});
void test("out-of-order replay receipts and skipped inputs match a quadratic refit", () => {
  const rows = [
    ...rowsFor(77, 60),
    ...[400, 100, 250, 10].map((min) => receipt(NOW - (450 - min) * 60_000_000)),
    receipt(NOW - 400 * 60_000_000, true),
  ];
  const { data, set, result } = actualReport(rows);
  assert.deepEqual(result, reference(data, set, rows));
  assert.match(
    result.stdout,
    pythonRegex(
      String.raw`\(\d/4\); 1 receipt\(s\) without replay inputs; invariant violations: 0`,
    ),
  );
});
void test("walk-forward evaluates 5000 attempts with linear evidence updates", () => {
  const rows = rowsFor(551, 5000).map((row) =>
    row.risk === "high" ? { ...row, risk: "low" } : row,
  );
  const data = inputs(),
    set = dataset(rows);
  const covered = calibrationFit(set, data.catalog, data.settings, NOW).covered;
  const addDescriptor = Object.getOwnPropertyDescriptor(Evidence.prototype, "add");
  const replaceDescriptor = Object.getOwnPropertyDescriptor(Evidence.prototype, "replace");
  assert.ok(addDescriptor && replaceDescriptor);
  const origAdd = addDescriptor.value as Evidence["add"];
  const origReplace = replaceDescriptor.value as Evidence["replace"];
  let addCount = 0;
  let replaceCount = 0;
  Evidence.prototype.add = function (...args: Parameters<Evidence["add"]>) {
    addCount++;
    return origAdd.apply(this, args);
  };
  Evidence.prototype.replace = function (...args: Parameters<Evidence["replace"]>) {
    replaceCount++;
    return origReplace.apply(this, args);
  };
  let result: ReturnType<typeof checkCalibration>;
  try {
    result = checkCalibration(data, set, rows, NOW, covered, []);
  } finally {
    Object.defineProperty(Evidence.prototype, "add", addDescriptor);
    Object.defineProperty(Evidence.prototype, "replace", replaceDescriptor);
  }
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, pythonRegex("walk-forward: 5000 predictions"));
  assert.match(result.stdout, pythonRegex("invariant violations: 0"));
  assert.ok(addCount > 0 && addCount <= set.samples.length);
  assert.ok(replaceCount <= 2 * set.samples.length);
});

void test("checkCalibration handles >64 candidates and arbitrary safe-integer priorities", () => {
  const manyIds = Array.from({ length: 70 }, (_, i) => `cand-${String(i).padStart(2, "0")}`);
  const manyCatalog = asYaml({
    models: [
      { id: "model-a", cost: "flat" },
      { id: "model-b", cost: "flat" },
      ...manyIds.map((id) => ({ id, cost: "flat" })),
    ],
  });
  const baseData = { ...inputs(), catalog: manyCatalog };
  const manyRungs = manyIds.map((id) => `pool-a:${id}@high`);
  const largeReceipt: Row = {
    event: "select-receipt",
    ts: date(NOW - DAY),
    role: "implementer",
    complexity: "standard",
    risk: "low",
    candidates: manyRungs,
    rung: manyRungs[0],
    score_breakdown: Object.fromEntries(
      manyRungs.map((rung, i) => [
        rung,
        {
          calibration_replay: {
            hard: [0, i * 1_500_000, 0, 0, 0, 0],
            tail: i,
            pacing: 0,
            emergency: false,
          },
        },
      ]),
    ),
  };
  const emptySet = dataset([]);
  const ok = checkCalibration(baseData, emptySet, [largeReceipt], NOW, true, []);
  assert.equal(ok.status, "handled");
  assert.equal(ok.exitCode, 0);
  assert.match(
    ok.stdout,
    pythonRegex(
      "flip rate: 0[.]0% \\(0/1\\); 0 receipt\\(s\\) without replay inputs; invariant violations: 0",
    ),
  );

  const invertedReceipt: Row = {
    event: "select-receipt",
    ts: date(NOW - DAY),
    role: "implementer",
    complexity: "standard",
    risk: "low",
    candidates: ["pool-a:model-a@high", "pool-a:model-b@high"],
    rung: "pool-a:model-a@high",
    score_breakdown: {
      "pool-a:model-a@high": {
        calibration_replay: {
          hard: [1, Number.MIN_SAFE_INTEGER, 0, 0, 0, 0],
          tail: 0,
          pacing: 0,
          emergency: false,
        },
      },
      "pool-a:model-b@high": {
        calibration_replay: {
          hard: [0, Number.MAX_SAFE_INTEGER, 0, 0, 0, 0],
          tail: 1,
          pacing: 0,
          emergency: false,
        },
      },
    },
  };
  const bad = checkCalibration(baseData, emptySet, [invertedReceipt], NOW, true, []);
  assert.equal(bad.status, "handled");
  assert.equal(bad.exitCode, 1);
  assert.match(bad.stdout, pythonRegex("invariant violations: 1"));
});
