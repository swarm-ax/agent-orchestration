import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { requirePortableApprovals } from "./approval-portability.ts";
import { standingEmergencyAccess, unexpired } from "./emergency-grants.ts";
import { Defer } from "./text.ts";

const now = { ms: Date.UTC(2026, 5, 1, 12), offsetMinutes: 0 };
const date = "2026-06-01";
const entry: YamlMap = new Map();

void test("emergency expiry stays exclusive at microsecond resolution", () => {
  for (const [clock, open] of [
    ["T11:59:59.999999Z", false],
    ["T12:00:00.000000Z", false],
    ["T12:00:00.000001Z", true],
    ["X12:00:01+00:00:01", false],
    [" 11:00:00.001-01:00", true],
    ["T12:00:01+00:00:00.000001", true],
    ["T17:30:15.123456+05:30:15.123456", false],
    ["T12:00:01+24:00", false],
    ["T12:00:01", false],
    ["T12:00:60Z", false],
  ] as const)
    assert.equal(unexpired(entry, date + clock, now), open, clock);
});

void test("neither interpreter can decide a version-dependent grant for the other", () => {
  for (const stamp of [
    "20260601T120001Z",
    "2026-W23-1T12:00:01Z",
    ...["12.123Z", "12:00.123456Z", "24:00:00Z", "24:00:000Z", "24:00:00.000Z"].map(
      (t) => date + "T" + t,
    ),
    ...["ZZ", "+00", "+0000", ".1Z", ".1234Z", ".1234567Z", ",123Z"].map(
      (zone) => date + "T12:00:01" + zone,
    ),
  ]) {
    assert.throws(() => unexpired(entry, stamp, now), Defer, stamp);
    const assets = parseYaml(`preferences:
  approved_emergency:
    - target: 'pool:*'
    - target: 'pool:*'
      until: "${stamp}"
`) as YamlMap;
    assert.throws(() => standingEmergencyAccess(assets, new Map(), now), Defer, stamp);
  }
});

void test("both approval lists inspect each reset reading and the backstop", () => {
  for (const key of ["approved_fast", "approved_emergency"]) {
    for (const field of ["backstop", "resets_at"]) {
      for (const clock of ["12:00:01.1Z", "12:00:01.123Z", "12:00:01,123Z"]) {
        const stamp = date + "T" + clock;
        const assets = parseYaml(`preferences:
  ${key}:
    - target: pool
      until: next-reset
      backstop: "${field === "backstop" ? stamp : date + "T12:00:02Z"}"
      bound:
        - scope: "('pool', None, '')"
          used_percent: 80
        - scope: "('pool', None, 3600)"
          resets_at: "${field === "resets_at" ? stamp : date + "T12:00:01Z"}"
`) as YamlMap;
        const check = () => requirePortableApprovals(assets);
        if (clock === "12:00:01.123Z") assert.doesNotThrow(check);
        else assert.throws(check, Defer);
      }
    }
  }
});
