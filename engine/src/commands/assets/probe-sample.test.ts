// AC-16d1 inventory (orch_probe.py 29-88, 373-430):
// - helpers: STATUS_RANK, quotaStatus, parseMs, probeWindowStatuses, summarizeGroups,
//   isErrorExhaustion, scopeRecoveredInProbe, keepErrorExhaustion, quotaSamples
// - policy/lock: restrictivePolicy, policyOnlyGroup, groupModelNames, isLockCarrier,
//   modelLockedUntil, keepUnprobedPolicies, noticePolicyChange
// (AC-16d2 will add matchSampleGroups, preserveProviderLock, mergeGroupSample, mergeAccountSample.)
import assert from "node:assert/strict";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import {
  groupModelNames,
  isErrorExhaustion,
  isLockCarrier,
  keepErrorExhaustion,
  keepUnprobedPolicies,
  modelLockedUntil,
  noticePolicyChange,
  parseMs,
  policyOnlyGroup,
  probeWindowStatuses,
  quotaSamples,
  quotaStatus,
  restrictivePolicy,
  scopeRecoveredInProbe,
  STATUS_RANK,
  summarizeGroups,
  type ProbeEmit,
  type ProbeGroup,
  type ProbeNow,
  type ProbeScope,
} from "./entry-probe-sample.ts";

const NOW_MS = Date.parse("2026-12-25T10:00:00Z");
const NOW: ProbeNow = { ms: NOW_MS, offsetMinutes: 0 };

void test("STATUS_RANK, quotaStatus, parseMs, and basic classifiers", () => {
  assert.deepEqual(STATUS_RANK, { ok: 0, low: 1, exhausted: 2 });
  assert.equal(quotaStatus(50, 80, 100), "ok");
  assert.equal(quotaStatus(80, 80, 100), "low");
  assert.equal(quotaStatus(100, 80, 100), "exhausted");
  assert.equal(parseMs("2026-12-25T10:00:00Z", NOW), NOW_MS);
  assert.equal(
    parseMs("2026-12-25", { ms: NOW_MS, offsetMinutes: 120 }),
    Date.UTC(2026, 11, 25, 21, 59, 59),
  );
  assert.equal(parseMs("2026-02-30", NOW), undefined);
  assert.equal(parseMs("unknown", NOW), undefined);
  assert.throws(() => parseMs(12345, NOW));
  assert.equal(parseMs("2026-12-25T10:00:00.123456Z", NOW), NOW_MS + 0.456 + 123);
  assert.throws(() => parseMs("2026/12/25", NOW));
  assert.equal(restrictivePolicy(["ending"]), "ending");
  assert.equal(restrictivePolicy(["spend-first"]), "spend-first");
  assert.equal(restrictivePolicy(["normal"]), "normal");
  assert.equal(restrictivePolicy(["ending", "spend-first"]), "spend-first");
  assert.equal(restrictivePolicy(["ending", "preserve", "spend-first"]), "preserve");
  assert.equal(restrictivePolicy(["normal", 42]), "avoid");
  assert.equal(policyOnlyGroup({ name: "g", policy: "preserve" }), true);
  assert.equal(policyOnlyGroup({ name: "g", policy: "preserve", status: "ok" }), false);
  assert.equal(policyOnlyGroup({ name: "g", unprobed: true }), true);
  assert.deepEqual(groupModelNames({ name: "m1" }), ["m1"]);
  assert.deepEqual(groupModelNames({ name: "g", models: ["m1", "", "m2"] }), ["m1", "m2"]);
  assert.equal(
    isLockCarrier({ name: "m1", models: ["m1"], exhausted_models: { m1: "2026-12-26T00:00:00Z" } }),
    true,
  );
  assert.equal(
    isLockCarrier({ name: "m1", models: ["m1"], exhausted_models: {}, status: "ok" }),
    false,
  );
  assert.equal(
    modelLockedUntil({ exhausted_models: { m1: "2026-12-26T00:00:00Z" } }, "m1", NOW),
    Date.parse("2026-12-26T00:00:00Z"),
  );
  assert.equal(
    modelLockedUntil({ exhausted_models: { m1: "2026-12-24T00:00:00Z" } }, "m1", NOW),
    undefined,
  );
  assert.throws(() =>
    modelLockedUntil({ exhausted_models: ["bad"] as unknown as Record<string, string> }, "m1", NOW),
  );
});

void test("probeWindowStatuses handles informational, blocking max, and manual_reset identity", () => {
  const sample: ProbeScope = {
    used_percent: 100,
    window: "5h",
    windows: [
      { window: "info", used_percent: 100, informational: true },
      { window: "5h", used_percent: 100, resets_at: "2026-12-25T12:00:00Z" },
      { window: "7d", used_percent: 100, resets_at: "2026-12-26T00:00:00Z", status: "exhausted" },
      { window: "unk", used_percent: 100, resets_at: null },
    ],
  };
  const { summary, windows } = probeWindowStatuses(sample, 80, 100, true);
  assert.equal(windows[0]?.status, "ok");
  assert.equal(windows[1]?.status, "low");
  assert.equal(windows[2]?.status, "exhausted");
  assert.equal(windows[3]?.status, "low");
  assert.equal(summary.window, "unk");
  assert.equal(summary.status, "low");
  assert.equal(summary, windows[3]);
});

void test("probeWindowStatuses defers when non-informational window lacks numeric used_percent", () => {
  assert.throws(() =>
    probeWindowStatuses(
      { windows: [{ window: "5h", used_percent: "bad" as unknown as number }] },
      80,
      100,
      false,
    ),
  );
});

void test("summarizeGroups prefers non-carrier observed groups and sorts exhausted by reset", () => {
  const groups: ProbeGroup[] = [
    { name: "unprobed", unprobed: true, status: "ok", used_percent: 0 },
    { name: "carrier", exhausted_models: { m: "2026-12-26T00:00:00Z" } },
    {
      name: "e-late",
      status: "exhausted",
      exhausted_until: "2026-12-26T05:00:00Z",
      used_percent: 100,
    },
    {
      name: "e-early",
      status: "exhausted",
      exhausted_until: "2026-12-26T01:00:00Z",
      used_percent: 100,
    },
  ];
  assert.equal(summarizeGroups(groups, NOW).name, "e-early");
  const carrierOnly: ProbeGroup[] = [
    { name: "carrier", exhausted_models: { m: "2026-12-26T00:00:00Z" } },
  ];
  assert.equal(summarizeGroups(carrierOnly, NOW).name, "carrier");
  assert.deepEqual(summarizeGroups([], NOW), {});
});

void test("isErrorExhaustion, scopeRecoveredInProbe, and keepErrorExhaustion", () => {
  const errPrev: ProbeScope = {
    status: "exhausted",
    exhausted_until: "2026-12-25T15:00:00Z",
    resets_at: "2026-12-25T12:00:00Z",
    used_percent: 50,
    window: "5h",
  };
  assert.equal(isErrorExhaustion(errPrev), true);
  assert.equal(
    isErrorExhaustion({
      status: "exhausted",
      exhausted_until: "2026-12-25T12:00:00Z",
      resets_at: "2026-12-25T12:00:00Z",
    }),
    false,
  );
  assert.equal(scopeRecoveredInProbe(errPrev, "exhausted", 0, "reset", null, NOW), false);
  assert.equal(scopeRecoveredInProbe(errPrev, "ok", 0, "5h", null, NOW), true);
  assert.equal(scopeRecoveredInProbe(errPrev, "ok", 60, "5h", "2026-12-25T13:00:00Z", NOW), true);
  assert.equal(keepErrorExhaustion(errPrev, "low", 50, "5h", "2026-12-25T12:00:00Z", NOW), true);
  assert.equal(keepErrorExhaustion(errPrev, "ok", 40, "5h", "2026-12-25T12:00:00Z", NOW), false);
  assert.equal(
    keepErrorExhaustion(
      { ...errPrev, exhausted_until: "2026-12-25T09:00:00Z" },
      "ok",
      50,
      "5h",
      null,
      NOW,
    ),
    false,
  );
});

void test("quotaSamples emits rows matching _window_usage rules", () => {
  const rows = quotaSamples("ag", {
    groups: [
      {
        name: "G1",
        windows: [
          {
            window: "5h",
            used_percent: 25,
            resets_at: "2026-12-25T12:00:00Z",
            informational: true,
          },
          { window: "bad", used_percent: 105 },
          { window: "bool", used_percent: true as unknown as number },
        ],
      },
      { name: "G2", window: "7d", used_percent: 0, resets_at: null },
    ],
  });
  assert.deepEqual(rows, [
    {
      provider: "ag",
      window: "5h",
      used_percent: 25,
      resets_at: "2026-12-25T12:00:00Z",
      informational: true,
      group: "G1",
    },
    { provider: "ag", window: "7d", used_percent: 0, resets_at: null, group: "G2" },
  ]);
});

void test("keepUnprobedPolicies and noticePolicyChange merge overlaps and disambiguate names", () => {
  const emits: ProbeEmit[] = [];
  const notice = (
    name: string,
    oldPolicy: unknown,
    newPolicy: string,
    sources: readonly ProbeGroup[],
  ) => {
    noticePolicyChange(
      "/tmp/assets.yaml",
      "ag",
      (e) => emits.push(e),
      name,
      oldPolicy,
      newPolicy,
      sources,
    );
  };
  const persisted: ProbeGroup[] = [{ name: "Pool A", models: ["m1"], status: "ok" }];
  const existing: ProbeGroup[] = [
    { name: "Pool A", models: ["m2"], policy: "preserve" },
    { name: "Pool A (unprobed)", models: ["m2"], policy: "avoid" },
    { name: "Pool A (unprobed)", models: ["m3"], policy: "ending" },
  ];
  const out = keepUnprobedPolicies(existing, persisted, notice);
  assert.equal(out.length, 3);
  assert.equal(out[1]?.name, "Pool A (unprobed)");
  assert.equal(out[1].policy, "avoid");
  assert.equal(out[1].unprobed, true);
  assert.equal(out[2]?.name, "Pool A (unprobed) 2");
  assert.equal(emits.length, 1);
  assert.equal(emits[0]?.policyChange, true);
  assert.match(emits[0].text, pythonRegex(String.raw`policy-only group 'Pool A \(unprobed\)'`));
});

void test("live clocks preserve microseconds across locks, resets and recovery", async () => {
  const { parseLiveProbeNow } = await import("./probe-live-args.ts");
  const { now } = parseLiveProbeNow("2026-W52-5T10:00:30.000001+00:00:30", { TZ: "UTC" });
  assert.equal(now.ms, NOW_MS + 0.001);
  const before = "20261225T100000.000001Z";
  const after = "20261225T100000.000002Z";
  assert.equal(modelLockedUntil({ exhausted_models: { m: before } }, "m", now), undefined);
  assert.equal(modelLockedUntil({ exhausted_models: { m: after } }, "m", now), NOW_MS + 0.002);
  const prev = { window: "5h", resets_at: before };
  assert.equal(scopeRecoveredInProbe(prev, "ok", 50, "5h", after, now), true);
  assert.equal(scopeRecoveredInProbe(prev, "ok", 50, "5h", before, now), false);
});

void test("fallback uses one caller clock and historical offset seconds survive display", async () => {
  const { probeClock } = await import("./probe-clock.ts");
  const at = new Date("2026-12-31T23:59:59.234Z");
  const env = { TZ: "Asia/Kathmandu" };
  const fallback = probeClock("bogus", env, at);
  assert.equal(fallback.seconds, "2027-01-01T05:44:59+05:45");
  assert.equal(fallback.now.ms, at.getTime());
  assert.deepEqual(probeClock(undefined, env, at), fallback);
  const old = probeClock(undefined, { TZ: "Europe/Paris" }, new Date("1900-01-01T00:00:00Z"));
  assert.equal(old.seconds, "1900-01-01T00:09:21+00:09:21");
  assert.equal(parseMs("1900-01-01T00:09:21", old.now), old.now.ms);
});
