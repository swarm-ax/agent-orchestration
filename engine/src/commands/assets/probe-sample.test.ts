// AC-16d inventory (orch_probe.py 29-88, 315-678):
// - helpers: STATUS_RANK, quotaStatus, parseMs, probeWindowStatuses, summarizeGroups,
//   isErrorExhaustion, scopeRecoveredInProbe, keepErrorExhaustion, quotaSamples
// - policy/lock: restrictivePolicy, policyOnlyGroup, groupModelNames, isLockCarrier,
//   keepUnprobedPolicies, noticePolicyChange, preserveProviderLock
// - merge: matchSampleGroups, mergeGroupSample, mergeAccountSample (pure returns for K6)
import assert from "node:assert/strict";
import test from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import {
  groupModelNames,
  isErrorExhaustion,
  isLockCarrier,
  keepErrorExhaustion,
  keepUnprobedPolicies,
  matchSampleGroups,
  mergeAccountSample,
  mergeGroupSample,
  noticePolicyChange,
  parseMs,
  policyOnlyGroup,
  preserveProviderLock,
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
  assert.throws(() => parseMs("2026-12-25T10:00:00.123456Z", NOW));
  assert.throws(() => parseMs("2026/12/25", NOW));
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

void test("matchSampleGroups matches by name/model, applies policy overlap, and keeps error lock", () => {
  const existing: ProbeGroup[] = [
    {
      name: "Alpha",
      models: ["m1"],
      status: "exhausted",
      exhausted_until: "2026-12-25T16:00:00Z",
      status_note: "rate limit",
      unparsed: true,
      policy: "preserve",
    },
    { name: "Overlap", models: ["m2"], policy: "avoid" },
  ];
  const result = {
    groups: [
      {
        name: "Alpha",
        models: ["m1"],
        used_percent: 50,
        window: "5h",
        resets_at: "2026-12-25T12:00:00Z",
      },
      { name: "Beta", models: ["m2"], used_percent: 100, window: "5h" },
    ],
  };
  const { matchedIds, persistedGroups } = matchSampleGroups(existing, result, {
    threshold: 80,
    exhaustedThreshold: 100,
    manualReset: true,
    now: NOW,
    policyGroups: existing,
  });
  assert.equal(matchedIds.length, 2);
  assert.equal(persistedGroups[0]?.status, "exhausted");
  assert.equal(persistedGroups[0].exhausted_until, "2026-12-25T16:00:00Z");
  assert.equal(persistedGroups[0].unparsed, true);
  assert.equal(persistedGroups[1]?.status, "low");
  assert.equal(persistedGroups[1].policy, "avoid");
});

void test("preserveProviderLock evaluates all_zero and any_group_recovered", () => {
  const p = { status: "exhausted", exhausted_until: "2026-12-25T18:00:00Z", status_note: "err" };
  const existing: ProbeGroup[] = [
    { name: "G1", status: "exhausted", used_percent: 50, window: "5h" },
  ];
  assert.deepEqual(
    preserveProviderLock(
      p,
      existing,
      [{ name: "G1", status: "low", used_percent: 80, window: "5h" }],
      "low",
      { manualReset: false, exhaustedThreshold: 100, now: NOW },
    ),
    { keepProvErr: true, status: "exhausted" },
  );
  assert.deepEqual(
    preserveProviderLock(
      p,
      existing,
      [{ name: "G1", status: "ok", used_percent: 0, window: "5h" }],
      "ok",
      { manualReset: false, exhaustedThreshold: 100, now: NOW },
    ),
    { keepProvErr: false, status: "ok" },
  );
  assert.deepEqual(
    preserveProviderLock(
      p,
      existing,
      [{ name: "G1", status: "ok", used_percent: 20, window: "5h" }],
      "ok",
      { manualReset: false, exhaustedThreshold: 100, now: NOW },
    ),
    { keepProvErr: false, status: "ok" },
  );
});

void test("mergeGroupSample carries live model locks before unprobed groups and emits summary", () => {
  const p = {
    id: "ag",
    groups: [
      {
        name: "G1",
        models: ["m1"],
        status: "ok",
        exhausted_models: { m1: "2026-12-26T00:00:00Z", old: "2026-12-24T00:00:00Z" },
      },
      {
        name: "Solo",
        models: ["m-solo"],
        policy: "preserve",
        exhausted_models: { "m-solo": "2026-12-26T00:00:00Z" },
      },
    ],
  };
  const out = mergeGroupSample(
    p,
    {
      groups: [
        {
          name: "G1",
          models: ["m1"],
          used_percent: 40,
          window: "5h",
          resets_at: "2026-12-25T15:00:00Z",
        },
      ],
      unmatched: ["ghost"],
    },
    {
      cfg: {},
      assetsPath: "/tmp/assets.yaml",
      pid: "ag",
      now: NOW,
      threshold: 80,
      exhaustedThreshold: 100,
      manualReset: false,
      worst: 0,
    },
  );
  const groups = out.fields.groups as ProbeGroup[];
  assert.deepEqual(
    groups.map((g) => g.name),
    ["G1", "m-solo", "Solo"],
  );
  assert.deepEqual(groups[0]?.exhausted_models, { m1: "2026-12-26T00:00:00Z" });
  assert.deepEqual(groups[1]?.exhausted_models, { "m-solo": "2026-12-26T00:00:00Z" });
  assert.equal(groups[1].policy, "preserve");
  assert.equal(groups[2]?.unprobed, true);
  assert.equal(out.worst, 0);
  assert.deepEqual(out.tallyDelta, { ok: 1 });
  assert.ok(out.emits.some((e) => e.text.includes("unmatched model names kept as-is: ghost")));
});

void test("mergeAccountSample handles spend_note, resets_day, windows, and manual_reset", () => {
  const out = mergeAccountSample(
    { id: "claude", resets_day: 15, manual_reset: true },
    {
      used_percent: 100,
      window: "5h",
      spend_observed: true,
      status_note: "$50 used",
      windows: [
        { window: "5h", used_percent: 100, resets_at: "2026-12-25T15:00:00Z" },
        { window: "7d", used_percent: 30, informational: true },
      ],
    },
    {
      assetsPath: "/tmp/assets.yaml",
      pid: "claude",
      now: NOW,
      threshold: 80,
      exhaustedThreshold: 100,
      manualReset: true,
      worst: 0,
    },
  );
  assert.equal(out.fields.status, "low");
  assert.equal(out.fields.spend_note, "$50 used; monthly reset day 15 (time unknown)");
  assert.equal(out.worst, 3);
  assert.deepEqual(out.tallyDelta, { low: 1 });
  assert.equal(out.emits.length, 3);
  assert.match(out.emits[2]?.text ?? "", pythonRegex(String.raw`, informational\)\Z`));
});

void test("mergeGroupSample defers on unmodeled exhausted_models shape", () => {
  assert.throws(() =>
    mergeGroupSample(
      {
        id: "ag",
        groups: [
          {
            name: "G1",
            models: ["m1"],
            exhausted_models: ["bad"] as unknown as Record<string, string>,
          },
        ],
      },
      { groups: [{ name: "G1", models: ["m1"], used_percent: 10, window: "5h" }] },
      {
        cfg: {},
        assetsPath: "/tmp/a.yaml",
        pid: "ag",
        now: NOW,
        threshold: 80,
        exhaustedThreshold: 100,
        manualReset: false,
        worst: 0,
      },
    ),
  );
});
