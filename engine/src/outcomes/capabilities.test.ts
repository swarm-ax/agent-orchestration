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
  isCapabilityEvidenceRow,
  isQuarantined,
  PageCUSUM,
  probeCapabilityLines,
  quarantines,
  selectCapabilityAdvisory,
  THETA_CAP,
  THRESHOLD,
  type CapabilityField,
  type CapabilityQuarantine,
  type CapabilityState,
} from "./capabilities.ts";
import { python } from "./synthetic.test.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const contractPath = join(repoRoot, "engine/contracts/sequential-v1.json");
const contract = JSON.parse(readFileSync(contractPath, "utf8")) as {
  tolerance: number;
  page_cusum: {
    cases: {
      id: string;
      input: { arms: number; steps: { ts: string | number; log_factors: number[] }[] };
      expected: {
        change_point: string | number | null;
        max_cusum: number;
        cusum_logs?: number[];
        start_ts?: (string | number | null)[];
        checkpoint?: { arms: number; cusum_logs: number[]; start_ts: (string | number | null)[] };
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
        change_point: string | number | null;
        checkpoint: {
          theta0: number;
          fractions: number[];
          threshold: number;
          n: number;
          sr_log_r: (number | null)[];
          cusum: { arms: number; cusum_logs: number[]; start_ts: (string | number | null)[] };
        };
      };
    }[];
  };
};

const TOL = contract.tolerance;
const START_MS = Date.parse("2026-11-19T00:00:00Z");

const isoAt = (seconds: number): string => new Date(START_MS + seconds * 1000).toISOString();

function check(
  index: number,
  bad = false,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    event: "dispatch-check",
    ts: isoAt(index),
    harness: "t3",
    provider: "pool-a",
    result: bad ? "mismatch" : "ok",
    mismatches: bad ? ["model"] : [],
    missing: [],
    ...(bad ? {} : { effective: "pool-a:engine-a@high", executed_model: "engine-a" }),
    ...overrides,
  };
}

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

function serializeState(state: CapabilityState): CapabilityQuarantine[] {
  return [...state.values()].toSorted((a, b) =>
    `${a.harness}\0${a.provider}\0${a.field}`.localeCompare(
      `${b.harness}\0${b.provider}\0${b.field}`,
    ),
  );
}

void test("PageCUSUM matches sequential-v1 contract vectors and checkpoint round-trip", () => {
  for (const vector of contract.page_cusum.cases) {
    const cusum = new PageCUSUM(vector.input.arms);
    for (const step of vector.input.steps) cusum.update(step.log_factors, step.ts);
    assert.equal(cusum.changePoint(), vector.expected.change_point, vector.id);
    assertClose(cusum.maxCusum, vector.expected.max_cusum, `${vector.id} max_cusum`);
    if (vector.expected.cusum_logs !== undefined) {
      for (let i = 0; i < vector.expected.cusum_logs.length; i += 1) {
        assertClose(
          cusum.cusumLogs[i] ?? Number.NaN,
          vector.expected.cusum_logs[i] ?? Number.NaN,
          `${vector.id} cusum_logs[${i}]`,
        );
      }
    }
    if (vector.expected.start_ts !== undefined) {
      assert.deepEqual(cusum.startTs, vector.expected.start_ts, vector.id);
    }
    if (vector.expected.checkpoint !== undefined) {
      const resumed = PageCUSUM.fromDict(vector.expected.checkpoint);
      assert.equal(resumed.changePoint(), vector.expected.change_point, `${vector.id} resumed`);
      assert.deepEqual(resumed.startTs, vector.expected.checkpoint.start_ts, vector.id);
    }
  }
});

void test("BettingSREDetector matches sequential-v1 contract vectors, reset, and overflow", () => {
  for (const vector of contract.betting_sr_edetector.cases) {
    const det = new BettingSREDetector(
      vector.input.theta0,
      vector.input.fractions,
      vector.input.threshold,
    );
    for (const [z, ts] of vector.input.steps) det.update(z, ts);
    assert.equal(det.n, vector.expected.n, vector.id);
    assertClose(det.stat, vector.expected.stat, `${vector.id} stat`);
    assert.equal(det.triggered, vector.expected.triggered, vector.id);
    assert.equal(det.changePoint, vector.expected.change_point, vector.id);
    const dict = det.toDict();
    assert.equal(dict.n, vector.expected.checkpoint.n, vector.id);
    for (let i = 0; i < vector.expected.checkpoint.sr_log_r.length; i += 1) {
      assertClose(
        dict.sr_log_r[i] ?? Number.NaN,
        vector.expected.checkpoint.sr_log_r[i] ?? Number.NaN,
        `${vector.id} sr_log_r[${i}]`,
      );
    }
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
  assert.equal(spotless.n, 0);
  assert.equal(spotless.stat, 0);
  assert.equal(spotless.changePoint, null);

  const huge = BettingSREDetector.fromDict({
    ...new BettingSREDetector(0.2).toDict(),
    sr_log_r: [800, 800, 800],
  });
  assert.equal(huge.stat, Number.POSITIVE_INFINITY);
  assert.equal(huge.triggered, true);

  assert.throws(() => new BettingSREDetector(0));
  assert.throws(() => new BettingSREDetector(1));
  assert.throws(() => new BettingSREDetector(0.2, []));
  assert.throws(() => new BettingSREDetector(0.2, [0.5], 0));
  assert.throws(() => new BettingSREDetector(0.2).update(1.5));
  assert.throws(() => new BettingSREDetector(0.2).update(-0.1));
});

void test("BettingSREDetector differential parity against Python orch_sequential", () => {
  const cases = [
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
for case in json.load(sys.stdin):
    det = seq.BettingSREDetector(case["theta0"], case["fractions"], case["threshold"])
    stats = [det.update(z, ts) for z, ts in case["steps"]]
    out.append({"stats": stats, "triggered": det.triggered, "change_point": det.change_point, "dict": det.to_dict()})
json.dump(out, sys.stdout)
`;
  const expected = python(pyCode, repoRoot, cases) as {
    stats: number[];
    triggered: boolean;
    change_point: string | number | null;
    dict: {
      sr_log_r: (number | null)[];
      cusum: { cusum_logs: number[]; start_ts: (string | number | null)[] };
    };
  }[];
  cases.forEach((entry, idx) => {
    const det = new BettingSREDetector(entry.theta0, entry.fractions, entry.threshold);
    const stats = entry.steps.map(([z, ts]) =>
      det.update(z as number, ts as string | number | null),
    );
    const want = expected[idx];
    assert.ok(want !== undefined);
    stats.forEach((val, step) =>
      assertClose(val, want.stats[step] ?? Number.NaN, `case ${idx} step ${step}`),
    );
    assert.equal(det.triggered, want.triggered, `case ${idx} triggered`);
    assert.equal(det.changePoint, want.change_point, `case ${idx} change_point`);
    assert.deepEqual(det.toDict().cusum.start_ts, want.dict.cusum.start_ts, `case ${idx} start_ts`);
  });
});

void test("isCapabilityEvidenceRow covers all positive and negative row shapes", () => {
  const positives: unknown[] = [
    check(0, true),
    check(0, false, { result: "unverified", missing: ["effort"] }),
    check(0, false, { result: "ok", mismatches: ["service_tier"] }),
    check(0, false, { result: null, verified: false, missing: ["model"] }),
    check(0, false, { result: undefined, verified: true, mismatches: ["tool_use"] }),
    {
      event: "dispatch-check",
      harness: "t3",
      provider: undefined,
      effective: "pool-a:m@high",
      result: "mismatch",
      mismatches: ["model"],
    },
    {
      event: "dispatch-check",
      harness: "t3",
      provider_instance: "pool-i",
      result: "mismatch",
      missing: ["executed_model"],
    },
    { event: "failure", harness: "t3", provider: "pool-a", field: "executed_model" },
    { event: "failure", harness: "t3", provider: "pool-a", capability_field: "effort" },
    { event: "failure", harness: "t3", provider: "pool-a", mismatches: ["service_tier"] },
    { event: "failure", harness: "t3", provider: "pool-a", missing: ["tool_use"] },
    {
      event: "friction",
      harness: "t3",
      provider: "pool-a",
      failure_class: "tool",
      capability_field: "tool_use",
    },
    {
      event: "friction",
      harness: "t3",
      provider: "pool-a",
      failure_class: "unknown",
      capability_field: "effort",
    },
    {
      event: "friction",
      harness: "t3",
      effective: "pool-a:m@low",
      failure_class: "tool",
      capability_field: "service_tier",
    },
  ];
  for (const row of positives) {
    assert.equal(isCapabilityEvidenceRow(row), true, `expected true for ${JSON.stringify(row)}`);
    assert.equal(
      capabilityFailure(row),
      true,
      `expected capabilityFailure true for ${JSON.stringify(row)}`,
    );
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
    { event: "failure", harness: "t3", provider: "pool-a", field: "quota" },
    { event: "failure", harness: "t3", provider: "pool-a", mismatches: ["model"] },
    { event: "failure", harness: null, provider: "pool-a", field: "executed_model" },
    {
      event: "friction",
      harness: "t3",
      provider: "pool-a",
      failure_class: "quota",
      capability_field: "tool_use",
    },
    {
      event: "friction",
      harness: "t3",
      provider: "pool-a",
      failure_class: "context-cap",
      capability_field: "effort",
    },
    {
      event: "friction",
      harness: "t3",
      provider: "pool-a",
      failure_class: "tool",
      field: "effort",
    },
    {
      event: "friction",
      harness: "t3",
      provider: "pool-a",
      failure_class: "tool",
      capability_field: "quota",
    },
  ];
  for (const row of negatives) {
    assert.equal(isCapabilityEvidenceRow(row), false, `expected false for ${JSON.stringify(row)}`);
  }
});

void test("capabilityState quarantine, hysteresis, recovery, isolation, and advisories", () => {
  assert.equal(CLEAN_TO_CLEAR, 5);
  assert.deepEqual(CAPABILITY_FIELDS, ["executed_model", "effort", "service_tier", "tool_use"]);
  assert.equal(capabilityState([]).size, 0);
  assert.deepEqual(capabilityAdvisories([]), []);

  const stale = Array.from({ length: 15 }, (_, i) => check(i, true));
  const active = capabilityState(stale.slice(0, 10));
  assert.equal(isQuarantined(active, "t3", "pool-a", "executed_model"), true);
  assert.equal(isQuarantined(active, "t3", "pool-b", "executed_model"), false);
  assert.equal(isQuarantined(active, "codex", "pool-a", "executed_model"), false);
  assert.equal(active.size, 1);
  const entry = [...active.values()][0];
  assert.equal(entry?.change_point, stale[0]?.ts);
  assert.equal(entry?.clean_streak, 0);
  assert.equal(
    entry?.advisory,
    "t3/pool-a executed_model quarantined until five consecutive verified checks",
  );

  const verified = Array.from({ length: 5 }, (_, i) => check(15 + i, false));
  const after4 = capabilityState([...stale, ...verified.slice(0, 4)]);
  assert.equal([...after4.values()][0]?.clean_streak, 4);
  assert.equal(capabilityState([...stale, ...verified].toReversed()).size, 0);
  assert.equal(capabilityState([...stale, ...verified, check(20, true)]).size, 0);

  // Unverified dispatch-check resets clean_streak; different provider does not recover pool-a.
  const interrupted = capabilityState([
    ...stale.slice(0, 10),
    ...verified.slice(0, 4),
    check(19, false, { result: "unverified", missing: ["model"], executed_model: null }),
    ...Array.from({ length: 5 }, (_, i) => check(20 + i, false, { provider: "pool-b" })),
  ]);
  assert.equal([...interrupted.values()][0]?.clean_streak, 0);
  assert.equal(isQuarantined(interrupted, "t3", "pool-b", "executed_model"), false);

  // Advisory limit and select/probe formatting.
  const allFour = Array.from({ length: 10 }, (_, i) =>
    check(i, true, { mismatches: [...CAPABILITY_FIELDS] }),
  );
  assert.equal(capabilityState(allFour).size, 4);
  const advisories = capabilityAdvisories(allFour, { limit: 99 });
  assert.equal(advisories.length, 1);
  assert.equal(
    advisories[0],
    "advisory: t3/pool-a effort quarantined until five consecutive verified checks",
  );
  assert.deepEqual(capabilityAdvisories(allFour, { limit: 0 }), []);

  // Timestamp ties in quarantines(): failure replays before dispatch-check.
  const tiedFailure = { ...check(19, false), event: "failure", field: "executed_model" };
  const tiedState = quarantines([...stale, ...verified, tiedFailure]);
  assert.equal(tiedState.size, 1);
  assert.equal([...tiedState.values()][0]?.clean_streak, 1);

  // selectCapabilityAdvisory prefers winner provider on tie.
  const multiProvider = [
    ...Array.from({ length: 10 }, (_, i) => check(i, true, { provider: "pool-a" })),
    ...Array.from({ length: 10 }, (_, i) => check(i, true, { provider: "pool-b" })),
  ];
  assert.equal(
    selectCapabilityAdvisory(multiProvider, {
      harness: "t3",
      providers: ["pool-b", "pool-a"],
    }),
    "advisory: t3/pool-b executed_model quarantined until five consecutive verified checks",
  );
  assert.equal(
    selectCapabilityAdvisory(multiProvider, { harness: "codex", providers: ["pool-a"] }),
    undefined,
  );

  // probeCapabilityLines formats clean_streak and caps at 10 unless full=true.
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

  const cases = Array.from({ length: 150 }, (_, seed) => {
    let s = (seed + 1) * 2654435761;
    const next = (n: number): number => {
      s = (s * 48271) % 2147483647;
      return s % n;
    };
    const pick = <T>(arr: readonly T[]): T => arr[next(arr.length)] as T;
    const burst = seed % 3 === 0;
    const rows = Array.from({ length: burst ? 24 : 18 }, (_, i) => {
      const event = burst && i < 12 ? "dispatch-check" : pick(events);
      const tsKind = next(12);
      const ts =
        tsKind === 0
          ? null
          : tsKind === 1
            ? "bad-ts"
            : tsKind === 2
              ? "0000-01-01T00:00:00Z"
              : tsKind === 3
                ? isoAt(Math.floor(i / 2)).replace("Z", "+02:00")
                : isoAt(burst ? i : next(10));
      const row: Record<string, unknown> = {
        event,
        ts,
        harness: burst ? "t3" : pick(harnesses),
        provider: burst ? "pool-a" : pick(providers),
      };
      if (next(4) === 0) row.provider_instance = pick(providers);
      if (next(3) === 0) row.effective = pick(["pool-e:m@high", "pool-e:m", ":m@high", null]);
      if (event === "dispatch-check") {
        row.result = burst ? (i < 10 ? "mismatch" : "ok") : pick(results);
        row.verified = pick([true, false, null]);
        row.mismatches = burst && i < 10 ? ["model"] : next(2) === 0 ? [pick(fields)] : [];
        row.missing = next(4) === 0 ? [pick(fields)] : [];
        row.executed_model = pick(["engine-a", "", null]);
        row.tool_use = pick([true, false, "ok", null]);
      } else if (event === "failure") {
        row.field = pick([...fields, null]);
        row.capability_field = pick([...fields, null]);
        row.mismatches = next(2) === 0 ? [pick(fields)] : [];
        row.missing = next(3) === 0 ? [pick(fields)] : [];
      } else if (event === "friction") {
        row.failure_class = pick(classes);
        row.capability_field = pick([...fields, null]);
        row.field = pick([...fields, null]);
      }
      return row;
    });
    const asOf = seed % 5 === 0 ? isoAt(12) : null;
    return { rows, asOf };
  });

  const pyCode = String.raw`
import json, sys
from datetime import datetime, timezone
from itertools import chain
sys.path.insert(0, sys.argv[1])
import orch_capabilities as cap

def parse_as_of(val):
    if val is None:
        return None
    dt = datetime.fromisoformat(val[:-1] + "+00:00" if val.endswith("Z") else val)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)

out = []
for case in json.load(sys.stdin):
    rows = case["rows"]
    as_of = parse_as_of(case["asOf"])
    st = cap.capability_state(rows, as_of=as_of)
    failures, checks = [], []
    for row in rows:
        ev = row.get("event")
        if ev in ("dispatch-check", "failure", "friction"):
            (checks if ev == "dispatch-check" else failures).append(row)
    q = cap.capability_state(chain(failures, checks), as_of=as_of)
    out.append({
        "state": [st[k] for k in sorted(st)],
        "quarantines": [q[k] for k in sorted(q)],
        "advisories": cap.capability_advisories(rows),
        "failures": [cap.capability_failure(r) for r in rows],
    })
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
