// AC-16d2 inventory (orch_probe.py, pure ports; edit_provider and tally become return values):
// _match_sample_groups -> matchSampleGroups: name/model match, policy overlap, lock keep, manual_reset.
// _preserve_provider_lock -> preserveProviderLock: all_zero, any_group_recovered.
// _merge_group_sample -> mergeGroupSample: live locks to group/carrier, fields, clear, emits.
// _merge_account_sample -> mergeAccountSample: windows, reset, exhausted_until, spend_note, emits.
import assert from "node:assert/strict";
import test from "node:test";

import {
  matchSampleGroups,
  mergeAccountSample,
  mergeGroupSample,
  preserveProviderLock,
  type ProbeMergeOptions,
} from "./entry-probe-merge.ts";

const OPTIONS: ProbeMergeOptions = {
  cfg: {},
  assetsPath: "/tmp/assets.yaml",
  providerId: "ag",
  now: { ms: Date.parse("2026-12-25T10:00:00Z"), offsetMinutes: 0 },
  threshold: 80,
  exhaustedThreshold: 100,
  manualReset: false,
  worst: 0,
};
const LATER = "2026-12-26T00:00:00Z";

void test("matchSampleGroups falls back to a model match and leaves inputs alone", () => {
  const existing = [{ name: "Old", models: ["m1"], status: "ok", policy: "preserve" }];
  const before = structuredClone(existing);
  const sample = { groups: [{ name: "New", models: ["m1"], used_percent: 10, window: "5h" }] };
  const got = matchSampleGroups(existing, sample, OPTIONS);
  assert.deepEqual([...got.matched], existing);
  assert.equal(got.persisted[0]?.["policy"], "preserve");
  assert.deepEqual(existing, before);
});

void test("split sample groups both inherit the previous avoid policy", () => {
  const existing = [{ name: "Google", models: ["a", "b"], policy: "avoid" }];
  const sample = {
    groups: [
      { name: "First", models: ["a"], used_percent: 1, window: "5h" },
      { name: "Second", models: ["b"], used_percent: 1, window: "5h" },
    ],
  };
  const got = matchSampleGroups(existing, sample, OPTIONS);
  assert.deepEqual(
    got.persisted.map((group) => group["policy"]),
    ["avoid", "avoid"],
  );
});

void test("preserveProviderLock keeps an error lock until a group recovers", () => {
  const provider = { status: "exhausted", exhausted_until: LATER, status_note: "limit" };
  const groups = [{ name: "G", status: "ok", used_percent: 50, window: "5h" }];
  assert.deepEqual(preserveProviderLock(provider, [], groups, "ok", OPTIONS), {
    keep: true,
    status: "exhausted",
  });
  const zero = [{ name: "G", status: "ok", used_percent: 0, window: "5h" }];
  assert.deepEqual(preserveProviderLock(provider, [], zero, "ok", OPTIONS), {
    keep: false,
    status: "ok",
  });
});

void test("mergeGroupSample carries a live model lock ahead of unprobed groups", () => {
  const provider = {
    groups: [
      { name: "Kept", models: ["x"], policy: "avoid" },
      { name: "Solo", models: ["solo"], exhausted_models: { solo: LATER, gone: "2000-01-01" } },
    ],
  };
  const sample = { groups: [{ name: "G", models: ["m1"], used_percent: 100, window: "5h" }] };
  const got = mergeGroupSample(provider, sample, OPTIONS);
  const names = (got.fields["groups"] as { name: string }[]).map((g) => g.name);
  assert.deepEqual(names, ["G", "solo", "Kept"]);
  assert.equal(got.worst, 4);
  assert.deepEqual(got.tallyDelta, { exhausted: 1 });
});

void test("mergeAccountSample notes the monthly reset day with the spend note", () => {
  const sample = { used_percent: 90, window: "7d", spend_observed: true, status_note: "spend" };
  const got = mergeAccountSample({ resets_day: 5 }, sample, OPTIONS);
  assert.equal(got.fields["spend_note"], "spend; monthly reset day 5 (time unknown)");
  assert.deepEqual(got.emits, [{ text: "ag: low (90% of 7d)", compact: true }]);
});
