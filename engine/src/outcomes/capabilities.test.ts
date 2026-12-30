import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BettingSREDetector,
  bettingSrEDetector,
  CAPABILITY_FIELDS,
  CAPABILITY_FRACTIONS,
  capabilityAdvisories,
  capabilityFailure,
  capabilityState,
  CLEAN_TO_CLEAR,
  diffDiscovery,
  discoveryPairs,
  isCapabilityEvidenceRow,
  isQuarantined,
  isT3Discovery,
  loadDiscovery,
  PageCUSUM,
  probeCapabilityLines,
  quarantines,
  selectCapabilityAdvisory,
  THETA_CAP,
  THRESHOLD,
  type BettingSREDetectorDict,
  type CapabilityField,
  type CapabilityQuarantine,
  type CapabilityState,
  type DetectorTimestamp,
  type PageCUSUMDict,
} from "./capabilities.ts";
import { python } from "./synthetic.test.ts";

type Contract = {
  tolerance: number;
  page_cusum: {
    cases: {
      id: string;
      input: { arms: number; steps: { ts: string | number; log_factors: number[] }[] };
      expected: {
        change_point: DetectorTimestamp;
        max_cusum: number;
        cusum_logs?: number[];
        start_ts?: DetectorTimestamp[];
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
const START_MS = Date.parse("2026-11-19T00:00:00Z");
const isoAt = (seconds: number): string => new Date(START_MS + seconds * 1000).toISOString();

const check = (
  index: number,
  bad = false,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  event: "dispatch-check",
  ts: isoAt(index),
  harness: "t3",
  provider: "pool-a",
  result: bad ? "mismatch" : "ok",
  mismatches: bad ? ["model"] : [],
  missing: [],
  ...(bad ? {} : { effective: "pool-a:engine-a@high", executed_model: "engine-a" }),
  ...overrides,
});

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

const serializeState = (state: CapabilityState): CapabilityQuarantine[] =>
  [...state.values()].toSorted((a, b) =>
    `${a.harness}\0${a.provider}\0${a.field}`.localeCompare(
      `${b.harness}\0${b.provider}\0${b.field}`,
    ),
  );

void test("PageCUSUM matches sequential-v1 contract vectors and checkpoint round-trip", () => {
  for (const vector of contract.page_cusum.cases) {
    const cusum = new PageCUSUM(vector.input.arms);
    for (const step of vector.input.steps) cusum.update(step.log_factors, step.ts);
    assert.equal(cusum.changePoint(), vector.expected.change_point, vector.id);
    assertClose(cusum.maxCusum, vector.expected.max_cusum, `${vector.id} max_cusum`);
    vector.expected.cusum_logs?.forEach((want, i) =>
      assertClose(cusum.cusumLogs[i] ?? Number.NaN, want, `${vector.id} cusum_logs[${i}]`),
    );
    if (vector.expected.start_ts !== undefined)
      assert.deepEqual(cusum.startTs, vector.expected.start_ts, vector.id);
    if (vector.expected.checkpoint !== undefined) {
      const resumed = PageCUSUM.fromDict(vector.expected.checkpoint);
      assert.equal(resumed.changePoint(), vector.expected.change_point, `${vector.id} resumed`);
      assert.deepEqual(resumed.startTs, vector.expected.checkpoint.start_ts, vector.id);
    }
  }
});

void test("BettingSREDetector matches sequential-v1 contract vectors, reset, and overflow", () => {
  for (const vector of contract.betting_sr_edetector.cases) {
    const { theta0, fractions, threshold, steps } = vector.input;
    const det = new BettingSREDetector(theta0, fractions, threshold);
    for (const [z, ts] of steps) det.update(z, ts);
    assert.equal(det.n, vector.expected.n, vector.id);
    assertClose(det.stat, vector.expected.stat, `${vector.id} stat`);
    assert.equal(det.triggered, vector.expected.triggered, vector.id);
    assert.equal(det.changePoint, vector.expected.change_point, vector.id);
    const dict = det.toDict();
    assert.equal(dict.n, vector.expected.checkpoint.n, vector.id);
    vector.expected.checkpoint.sr_log_r.forEach((want, i) =>
      assertClose(
        dict.sr_log_r[i] ?? Number.NaN,
        want ?? Number.NaN,
        `${vector.id} sr_log_r[${i}]`,
      ),
    );
    const resumed = BettingSREDetector.fromDict(vector.expected.checkpoint);
    assertClose(resumed.stat, vector.expected.stat, `${vector.id} resumed stat`);
    assert.equal(resumed.changePoint, vector.expected.change_point, `${vector.id} resumed cp`);
  }

  const spotless = bettingSrEDetector([], THETA_CAP, {
    fractions: CAPABILITY_FRACTIONS,
    threshold: THRESHOLD,
  });
  for (let i = 0; i < 500; i += 1) spotless.update(0);
  assert.ok(spotless.stat < 15, `spotless stat ${spotless.stat}`);
  spotless.reset();
  assert.deepEqual([spotless.n, spotless.stat, spotless.changePoint], [0, 0, null]);

  const huge = BettingSREDetector.fromDict({
    ...new BettingSREDetector(0.2).toDict(),
    sr_log_r: [800, 800, 800],
  });
  assert.deepEqual([huge.stat, huge.triggered], [Number.POSITIVE_INFINITY, true]);

  for (const bad of [
    () => new BettingSREDetector(0),
    () => new BettingSREDetector(1),
    () => new BettingSREDetector(0.2, []),
    () => new BettingSREDetector(0.2, [0.5], 0),
    () => new BettingSREDetector(0.2).update(1.5),
    () => new BettingSREDetector(0.2).update(-0.1),
  ])
    assert.throws(bad);
});

void test("BettingSREDetector differential parity against Python orch_sequential", () => {
  const cases: {
    theta0: number;
    fractions: number[];
    threshold: number;
    steps: [number, DetectorTimestamp][];
  }[] = [
    {
      theta0: 0.1,
      fractions: [0.15, 0.35, 0.6],
      threshold: 100,
      steps: [
        [0, "a"],
        [1, "b"],
        [1, null],
        [0.5, 4],
        [1, "e"],
      ],
    },
    {
      theta0: 0.001,
      fractions: [0.25, 0.5, 0.75],
      threshold: 200,
      steps: [
        [0, 1],
        [1, 2],
        [1, 3],
        [0, 4],
        [1, 5],
      ],
    },
    {
      theta0: 0.5,
      fractions: [0.1, 0.5, 0.9],
      threshold: 50,
      steps: [
        [0.2, "t1"],
        [0.9, "t2"],
        [0.8, "t3"],
        [0.1, "t4"],
        [1, "t5"],
        [1, "t6"],
      ],
    },
  ];
  const pyCode = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_sequential as seq
out = []
for c in json.load(sys.stdin):
    d = seq.BettingSREDetector(c["theta0"], c["fractions"], c["threshold"])
    stats = [d.update(z, ts) for z, ts in c["steps"]]
    out.append({"stats": stats, "triggered": d.triggered, "change_point": d.change_point, "start_ts": d.to_dict()["cusum"]["start_ts"]})
json.dump(out, sys.stdout)
`;
  const expected = python(pyCode, repoRoot, cases) as {
    stats: number[];
    triggered: boolean;
    change_point: DetectorTimestamp;
    start_ts: DetectorTimestamp[];
  }[];
  cases.forEach((entry, idx) => {
    const det = new BettingSREDetector(entry.theta0, entry.fractions, entry.threshold);
    const stats = entry.steps.map(([z, ts]) => det.update(z, ts));
    const want = expected[idx];
    assert.ok(want !== undefined);
    stats.forEach((val, step) =>
      assertClose(val, want.stats[step] ?? Number.NaN, `case ${idx}[${step}]`),
    );
    assert.equal(det.triggered, want.triggered, `case ${idx} triggered`);
    assert.equal(det.changePoint, want.change_point, `case ${idx} change_point`);
    assert.deepEqual(det.toDict().cusum.start_ts, want.start_ts, `case ${idx} start_ts`);
  });
});

void test("isCapabilityEvidenceRow covers all positive and negative row shapes", () => {
  const fail = (extra: Record<string, unknown>) => ({
    event: "failure",
    harness: "t3",
    provider: "pool-a",
    ...extra,
  });
  const fric = (extra: Record<string, unknown>) => ({
    event: "friction",
    harness: "t3",
    provider: "pool-a",
    ...extra,
  });
  const positives: unknown[] = [
    check(0, true),
    check(0, false, { result: "unverified", missing: ["effort"] }),
    check(0, false, { result: "ok", mismatches: ["service_tier"] }),
    check(0, false, { result: null, verified: false, missing: ["model"] }),
    check(0, false, { result: undefined, verified: true, mismatches: ["tool_use"] }),
    check(0, true, { provider: undefined, effective: "pool-a:m@high" }),
    check(0, true, {
      provider: undefined,
      provider_instance: "pool-i",
      missing: ["executed_model"],
    }),
    fail({ field: "executed_model" }),
    fail({ capability_field: "effort" }),
    fail({ mismatches: ["service_tier"] }),
    fail({ missing: ["tool_use"] }),
    fric({ failure_class: "tool", capability_field: "tool_use" }),
    fric({ failure_class: "unknown", capability_field: "effort" }),
    fric({
      provider: undefined,
      effective: "pool-a:m@low",
      failure_class: "tool",
      capability_field: "service_tier",
    }),
  ];
  for (const row of positives) {
    assert.equal(isCapabilityEvidenceRow(row), true, JSON.stringify(row));
    assert.equal(capabilityFailure(row), true, JSON.stringify(row));
  }
  const negatives: unknown[] = [
    null,
    undefined,
    42,
    "dispatch-check",
    [],
    {},
    { event: "select", harness: "t3", provider: "pool-a", field: "effort", mismatches: ["model"] },
    { event: "complete", harness: "t3", provider: "pool-a", capability_field: "tool_use" },
    check(0, false),
    check(0, false, { result: "unverified", mismatches: [], missing: [] }),
    check(0, true, { harness: null }),
    check(0, true, { harness: "   " }),
    check(0, true, { harness: "t3\n" }),
    check(0, true, { provider: null, provider_instance: "", effective: "pool-a:engine-a" }),
    check(0, true, { provider: null, effective: ":engine-a@high" }),
    check(0, true, { result: "error" }),
    check(0, true, { mismatches: ["unrelated"] }),
    fail({ field: "quota" }),
    fail({ mismatches: ["model"] }),
    fail({ harness: null, field: "executed_model" }),
    fric({ failure_class: "quota", capability_field: "tool_use" }),
    fric({ failure_class: "context-cap", capability_field: "effort" }),
    fric({ failure_class: "tool", field: "effort" }),
    fric({ failure_class: "tool", capability_field: "quota" }),
  ];
  for (const row of negatives)
    assert.equal(isCapabilityEvidenceRow(row), false, JSON.stringify(row));
});

void test("capabilityState quarantine, hysteresis, recovery, isolation, and advisories", () => {
  assert.equal(CLEAN_TO_CLEAR, 5);
  assert.deepEqual(CAPABILITY_FIELDS, ["executed_model", "effort", "service_tier", "tool_use"]);
  assert.equal(capabilityState([]).size, 0);
  assert.deepEqual(capabilityAdvisories([]), []);

  const stale = Array.from({ length: 15 }, (_item, i) => check(i, true));
  const active = capabilityState(stale.slice(0, 10));
  assert.equal(isQuarantined(active, "t3", "pool-a", "executed_model"), true);
  assert.equal(isQuarantined(active, "t3", "pool-b", "executed_model"), false);
  assert.equal(isQuarantined(active, "codex", "pool-a", "executed_model"), false);
  assert.equal(active.size, 1);
  const entry = [...active.values()][0];
  assert.ok(entry !== undefined);
  assert.equal(entry.change_point, stale[0]?.ts);
  assert.equal(entry.clean_streak, 0);
  assert.equal(
    entry.advisory,
    "t3/pool-a executed_model quarantined until five consecutive verified checks",
  );

  const verified = Array.from({ length: 5 }, (_item, i) => check(15 + i, false));
  assert.equal(
    [...capabilityState([...stale, ...verified.slice(0, 4)]).values()][0]?.clean_streak,
    4,
  );
  assert.equal(capabilityState([...stale, ...verified].toReversed()).size, 0);
  assert.equal(capabilityState([...stale, ...verified, check(20, true)]).size, 0);

  const interrupted = capabilityState([
    ...stale.slice(0, 10),
    ...verified.slice(0, 4),
    check(19, false, { result: "unverified", missing: ["model"], executed_model: null }),
    ...Array.from({ length: 5 }, (_item, i) => check(20 + i, false, { provider: "pool-b" })),
  ]);
  assert.equal([...interrupted.values()][0]?.clean_streak, 0);
  assert.equal(isQuarantined(interrupted, "t3", "pool-b", "executed_model"), false);

  const allFour = Array.from({ length: 10 }, (_item, i) =>
    check(i, true, { mismatches: [...CAPABILITY_FIELDS] }),
  );
  assert.equal(capabilityState(allFour).size, 4);
  assert.deepEqual(capabilityAdvisories(allFour, { limit: 99 }), [
    "advisory: t3/pool-a effort quarantined until five consecutive verified checks",
  ]);
  assert.deepEqual(capabilityAdvisories(allFour, { limit: 0 }), []);

  const tiedFailure = { ...check(19, false), event: "failure", field: "executed_model" };
  const tiedState = quarantines([...stale, ...verified, tiedFailure]);
  assert.equal(tiedState.size, 1);
  assert.equal([...tiedState.values()][0]?.clean_streak, 1);

  const multiProvider = [
    ...Array.from({ length: 10 }, (_item, i) => check(i, true, { provider: "pool-a" })),
    ...Array.from({ length: 10 }, (_item, i) => check(i, true, { provider: "pool-b" })),
  ];
  assert.equal(
    selectCapabilityAdvisory(multiProvider, { harness: "t3", providers: ["pool-b", "pool-a"] }),
    "advisory: t3/pool-b executed_model quarantined until five consecutive verified checks",
  );
  assert.equal(
    selectCapabilityAdvisory(multiProvider, { harness: "codex", providers: ["pool-a"] }),
    undefined,
  );

  const manyProviders: Record<string, unknown>[] = [];
  for (let p = 0; p < 12; p += 1) {
    const provider = `pool-${String(p).padStart(2, "0")}`;
    for (let i = 0; i < 10; i += 1) manyProviders.push(check(i, true, { provider }));
    manyProviders.push(check(10, false, { provider }));
  }
  const capped = probeCapabilityLines(manyProviders);
  assert.equal(capped.length, 11);
  assert.equal(
    capped[0],
    "advisory: t3/pool-00 executed_model quarantined until five consecutive verified checks (1/5 consecutive verified checks)",
  );
  assert.equal(capped[10], "… 2 more (rerun with --full)");
  assert.equal(probeCapabilityLines(manyProviders, { full: true }).length, 12);
});

void test("differential parity against Python orch_capabilities across 150 randomized ledgers", () => {
  const fields: readonly (CapabilityField | "model" | "quota")[] = [
    ...CAPABILITY_FIELDS,
    "model",
    "quota",
  ];
  const harnesses = ["t3", "codex", "", null, "t3\n"];
  const providers = ["pool-a", "pool-b", " pool-c ", "", null];
  const events = ["dispatch-check", "dispatch-check", "failure", "friction", "select"];
  const results = ["ok", "verified", "mismatch", "unverified", "other", null];
  const classes = ["tool", "unknown", "quota", "context-cap", null];

  const pickTs = (next: (n: number) => number, burst: boolean, i: number): string | null => {
    const k = next(12);
    if (k === 0) return null;
    if (k === 1) return "bad-ts";
    if (k === 2) return "0000-01-01T00:00:00Z";
    return k === 3 ? isoAt(Math.floor(i / 2)).replace("Z", "+02:00") : isoAt(burst ? i : next(10));
  };

  const makeRow = (
    next: (n: number) => number,
    burst: boolean,
    i: number,
  ): Record<string, unknown> => {
    const pick = <T>(arr: readonly T[]): T => arr[next(arr.length)] as T;
    const event = burst && i < 12 ? "dispatch-check" : pick(events);
    const row: Record<string, unknown> = {
      event,
      ts: pickTs(next, burst, i),
      harness: burst ? "t3" : pick(harnesses),
      provider: burst ? "pool-a" : pick(providers),
    };
    if (next(4) === 0) row.provider_instance = pick(providers);
    if (next(3) === 0) row.effective = pick(["pool-e:m@high", "pool-e:m", ":m@high", null]);
    if (event === "dispatch-check") {
      Object.assign(row, {
        result: burst ? (i < 10 ? "mismatch" : "ok") : pick(results),
        verified: pick([true, false, null]),
        mismatches: burst && i < 10 ? ["model"] : next(2) === 0 ? [pick(fields)] : [],
        missing: next(4) === 0 ? [pick(fields)] : [],
        executed_model: pick(["engine-a", "", null]),
        tool_use: pick([true, false, "ok", null]),
      });
    } else if (event === "failure") {
      Object.assign(row, {
        field: pick([...fields, null]),
        capability_field: pick([...fields, null]),
        mismatches: next(2) === 0 ? [pick(fields)] : [],
        missing: next(3) === 0 ? [pick(fields)] : [],
      });
    } else if (event === "friction") {
      Object.assign(row, {
        failure_class: pick(classes),
        capability_field: pick([...fields, null]),
        field: pick([...fields, null]),
      });
    }
    return row;
  };

  const cases = Array.from({ length: 150 }, (_case, seed) => {
    let s = (seed + 1) * 2654435761;
    const next = (n: number): number => {
      s = (s * 48271) % 2147483647;
      return s % n;
    };
    const burst = seed % 3 === 0;
    const rows = Array.from({ length: burst ? 24 : 18 }, (_row, i) => makeRow(next, burst, i));
    return { rows, asOf: seed % 5 === 0 ? isoAt(12) : null };
  });

  const pyCode = String.raw`
import json, sys
from datetime import datetime, timezone
from itertools import chain
sys.path.insert(0, sys.argv[1])
import orch_capabilities as cap
def parse_as_of(val):
    if val is None: return None
    dt = datetime.fromisoformat(val[:-1] + "+00:00" if val.endswith("Z") else val)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
out = []
for case in json.load(sys.stdin):
    rows, as_of = case["rows"], parse_as_of(case["asOf"])
    st = cap.capability_state(rows, as_of=as_of)
    failures, checks = [], []
    for row in rows:
        ev = row.get("event")
        if ev in ("dispatch-check", "failure", "friction"):
            (checks if ev == "dispatch-check" else failures).append(row)
    q = cap.capability_state(chain(failures, checks), as_of=as_of)
    out.append({"state": [st[k] for k in sorted(st)], "quarantines": [q[k] for k in sorted(q)], "advisories": cap.capability_advisories(rows), "failures": [cap.capability_failure(r) for r in rows]})
json.dump(out, sys.stdout)
`;
  const expected = python(pyCode, repoRoot, cases) as {
    state: CapabilityQuarantine[];
    quarantines: CapabilityQuarantine[];
    advisories: string[];
    failures: boolean[];
  }[];

  let sawQuarantine = false;
  let sawCleanStreak = false;
  cases.forEach(({ rows, asOf }, idx) => {
    const want = expected[idx];
    assert.ok(want !== undefined);
    const gotState = serializeState(capabilityState(rows, { asOf }));
    const gotQuarantines = serializeState(quarantines(rows, { asOf }));
    if (gotState.length > 0) sawQuarantine = true;
    if (gotQuarantines.some((q) => q.clean_streak > 0)) sawCleanStreak = true;
    assert.deepEqual(gotState, want.state, `case ${idx} state`);
    assert.deepEqual(gotQuarantines, want.quarantines, `case ${idx} quarantines`);
    assert.deepEqual(capabilityAdvisories(rows), want.advisories, `case ${idx} advisories`);
    assert.deepEqual(rows.map(capabilityFailure), want.failures, `case ${idx} capabilityFailure`);
  });
  assert.ok(sawQuarantine, "differential corpus should exercise active quarantines");
  assert.ok(sawCleanStreak, "differential corpus should exercise clean_streak recovery");
});

void test("diffDiscovery handles autonomous T3, Codex, hidden, and field-drift cases", () => {
  const before = {
    discovery: {
      providers: [
        {
          providerInstanceId: "pool-a",
          models: [
            {
              id: "model-1",
              supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "low" }],
              serviceTiers: [{ id: "default" }, { id: "priority" }],
            },
            { id: "model-gone", efforts: ["medium"] },
            { id: "model-hidden", hidden: true, efforts: ["low"] },
          ],
        },
        { id: "pool-b", models: ["beta-1"] },
      ],
      fields: { tool_use: true, effort: true, service_tier: false },
    },
  };
  const after = {
    discovery: {
      providers: [
        {
          providerInstanceId: "pool-a",
          models: [
            {
              model: "model-1",
              efforts: ["low", "medium", "low"],
              service_tiers: ["default"],
            },
            { id: "model-new", efforts: ["high"] },
          ],
        },
        { id: "pool-b", models: ["beta-1"] },
      ],
      fields: { tool_use: false, effort: true, service_tier: true },
    },
  };

  assert.deepEqual(diffDiscovery(before, after), {
    new_models: ["pool-a:model-new"],
    removed_models: ["pool-a:model-gone"],
    changed_efforts: [
      { model: "pool-a:model-1", before: ["high", "low"], after: ["low", "medium"] },
    ],
    changed_tiers: [
      { model: "pool-a:model-1", before: ["default", "priority"], after: ["default"] },
    ],
    broken_fields: ["tool_use"],
  });

  // Bare list and Codex model/list result.data shapes
  assert.deepEqual(
    diffDiscovery(["m-a", { id: "m-b", efforts: ["low"] }], {
      result: {
        data: [
          { model: "m-a" },
          { id: "m-b", efforts: ["high"] },
          { id: "m-c" },
          { id: "m-hidden", hidden: true },
        ],
      },
    }),
    {
      new_models: ["m-c"],
      removed_models: [],
      changed_efforts: [{ model: "m-b", before: ["low"], after: ["high"] }],
      changed_tiers: [],
      broken_fields: [],
    },
  );
});

void test("diffDiscovery matches Python orch_capabilities.diff_discovery across edge cases", () => {
  const cases: { name: string; expected: unknown; live: unknown }[] = [
    { name: "null inputs", expected: null, live: null },
    { name: "empty objects", expected: {}, live: {} },
    {
      name: "bare list vs data wrapper",
      expected: ["a", { model: "b", efforts: ["high", "low"] }],
      live: { data: [{ id: "a" }, { id: "b", efforts: "not-a-list" }, { id: "c" }] },
    },
    {
      name: "fallback to second option key when first is not a list",
      expected: {
        models: [
          {
            id: "x",
            efforts: "invalid",
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: " " }],
            service_tiers: 123,
            serviceTiers: [{ id: "default" }, { id: "fast" }],
          },
        ],
      },
      live: {
        models: [{ id: "x", efforts: ["low"], service_tiers: ["default"] }],
      },
    },
    {
      name: "outer fields fallback vs inner fields override",
      expected: {
        fields: { executed_model: true, effort: true, tool_use: true, service_tier: true },
        discovery: { models: ["m"] },
      },
      live: {
        fields: { executed_model: true, effort: true, tool_use: true, service_tier: true },
        discovery: { fields: { executed_model: false }, models: ["m"] },
      },
    },
    {
      name: "provider id fallback and empty provider",
      expected: {
        providers: [
          { providerInstanceId: "", id: "inst", models: [{ id: "", model: "m1" }] },
          { id: "only-id", models: ["m2", { id: "m3", hidden: true }] },
        ],
      },
      live: {
        providers: [
          { providerInstanceId: "inst", models: [{ id: "m1", efforts: [] }] },
          { id: "only-id", models: ["m2", { id: "m3", hidden: false }] },
          "not-a-mapping",
        ],
      },
    },
    {
      name: "unicode code-point ordering",
      expected: { models: ["z", "é", "a", "😀"] },
      live: { models: ["é", "😀", "b"] },
    },
    {
      name: "whitespace id does not fall back to model",
      expected: { models: [{ id: "   ", model: "fallback" }] },
      live: { models: [{ id: "fallback" }] },
    },
    {
      name: "duplicate model names keep last entry",
      expected: {
        models: [
          { id: "dup", efforts: ["low"] },
          { id: "dup", efforts: ["high"] },
        ],
      },
      live: { models: [{ id: "dup", efforts: ["high"] }] },
    },
    {
      name: "non-list result.data falls through to data then models",
      expected: { result: { data: "bad" }, data: ["m1"], models: ["m2"] },
      live: { result: { data: null }, data: null, models: ["m2"] },
    },
  ];

  const pyCode = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_capabilities as cap
out = [cap.diff_discovery(c["expected"], c["live"]) for c in json.load(sys.stdin)]
json.dump(out, sys.stdout)
`;
  const expected = python(pyCode, repoRoot, cases) as unknown[];
  cases.forEach((spec, idx) => {
    assert.deepEqual(
      diffDiscovery(spec.expected, spec.live),
      expected[idx],
      `diffDiscovery parity: ${spec.name}`,
    );
  });
});

void test("loadDiscovery, isT3Discovery, and discoveryPairs match Python orch_capabilities", () => {
  const loadCases: { name: string; path: string; text: string; allowPairs: boolean }[] = [
    { name: "empty path", path: "  ", text: "{}", allowPairs: false },
    { name: "legacy pairs file", path: "pairs.txt", text: "acme:m1\n", allowPairs: true },
    {
      name: "json suffix forbids pairs fallback",
      path: "pairs.json",
      text: "acme:m1\n",
      allowPairs: true,
    },
    {
      name: "brace text forbids pairs fallback",
      path: "pairs.txt",
      text: " {bad",
      allowPairs: true,
    },
    {
      name: "bracket text forbids pairs fallback",
      path: "pairs.txt",
      text: "[bad",
      allowPairs: true,
    },
    { name: "scalar JSON rejected", path: "a.json", text: "42", allowPairs: false },
    {
      name: "object without models/providers rejected",
      path: "a.json",
      text: "{}",
      allowPairs: false,
    },
    {
      name: "invalid model label rejected",
      path: "a.json",
      text: '{"models": [123]}',
      allowPairs: false,
    },
    { name: "T3 providers valid", path: "t3.json", text: '{"providers": []}', allowPairs: false },
    {
      name: "Codex result.data valid",
      path: "cx.json",
      text: '{"result":{"data":[{"id":"m1"}]}}',
      allowPairs: false,
    },
    { name: "bare list valid", path: "list.json", text: '["m1"]', allowPairs: false },
  ];
  const pyLoad = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_capabilities as cap
out = []
for c in json.load(sys.stdin):
    try:
        out.append({"ok": True, "snapshot": cap.load_discovery(c["path"], text=c["text"], allow_pairs=c["allowPairs"])})
    except cap.DiscoveryUsageError as exc:
        out.append({"ok": False, "error": str(exc)})
json.dump(out, sys.stdout)
`;
  const expectedLoad = python(pyLoad, repoRoot, loadCases) as unknown[];
  loadCases.forEach((spec, idx) => {
    assert.deepEqual(
      loadDiscovery(spec.path, spec.text, spec.allowPairs),
      expectedLoad[idx],
      `loadDiscovery parity: ${spec.name}`,
    );
  });

  const t3 = {
    providers: [
      {
        providerInstanceId: "a",
        canRunChildTask: true,
        models: [{ id: "m1" }, { id: "h", hidden: true }],
      },
      { id: "b", canRunChildTask: true, disabled: true, models: [{ id: "m2" }] },
      { id: "c", canRunChildTask: false, models: [{ id: "m3" }] },
    ],
  };
  const codex = { provider: "openai", result: { data: [{ id: "m-a" }, { model: "m-b" }] } };
  const bare = ["m-x", "m-y"];
  assert.equal(isT3Discovery(t3), true);
  assert.equal(isT3Discovery(codex), false);
  assert.equal(isT3Discovery(bare), false);
  const allow = (p: Readonly<Record<string, unknown>>) =>
    p.canRunChildTask === true && p.disabled !== true && p.enabled !== false;
  assert.deepEqual(discoveryPairs(t3, allow), ["a:m1"]);
  assert.deepEqual(discoveryPairs(codex, allow), ["openai:m-a", "openai:m-b"]);
  assert.deepEqual(discoveryPairs(bare, allow), ["codex:m-x", "codex:m-y"]);
});
