import assert from "node:assert/strict";
import { test } from "node:test";

import { runWithoutPython } from "../commands/shared/standalone.ts";
import { markDecimal } from "../core/yaml-decimals.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { matches } from "./need-match.ts";
import { outcomeRow, stampOf } from "./rows.ts";
import { calibrationSettings } from "./settings.ts";

void test("identity corrections still require replay when Python is active", () => {
  const row = { event: "identity-correction", ts: "2026-12-01T10:00:00+00:00" };
  assert.throws(() => outcomeRow(row), pythonRegex("identity corrections need Python"));
  assert.equal(
    runWithoutPython(() => outcomeRow(row)),
    undefined,
  );
});

void test("capability failures retain attribution and malformed evidence keeps its normal projection", () => {
  const failure = {
    event: "failure",
    ts: "2026-12-01T10:00:00+00:00",
    provider: "pool",
    harness: "t3",
    field: "effort",
  };
  assert.deepEqual(outcomeRow({ ...failure, unexpected: 7 }), failure);
  const friction = { ...failure, event: "friction", failure_class: "context-cap" };
  assert.deepEqual(outcomeRow(friction), {
    event: friction.event,
    ts: friction.ts,
    failure_class: friction.failure_class,
  });
  assert.equal(outcomeRow({ ...failure, harness: null }), undefined);
});

void test("outcome dates handle basic and extended ISO weeks across calendar years", () => {
  const at = Date.parse("2021-01-03T12:00:00Z") * 1000 + 123456;
  assert.equal(stampOf("2020-W53-7T14:00:00.123456+02:00"), at);
  assert.equal(stampOf("2020W537T140000.123456+0200"), at);
  assert.equal(stampOf("2020W537914:00:00"), Date.parse("2021-01-03T14:00:00Z") * 1000);
  assert.equal(stampOf("2020-W53-14:00"), Date.parse("2020-12-28T14:00:00Z") * 1000);
  assert.equal(stampOf("2020-W53-7T14:00:00+02:00:00,1234567"), at - 246912);
  assert.equal(stampOf("2026-W49"), Date.parse("2026-11-30") * 1000);
  for (const invalid of ["2021-W53-7", "2020-W53-0", "2020-W53-7T24:01", "9999-W52-7", [], 7])
    assert.equal(stampOf(invalid), undefined, String(invalid));
  assert.equal(stampOf(20261201), Date.parse("2026-12-01") * 1000);
  assert.equal(stampOf(20261201, true), undefined);
  assert.equal(stampOf({ "\u0000float": 20261201 }), undefined);
});

void test("calibration settings honor integer minima and use defaults for invalid numbers", () => {
  const minimum = new Map([["min_items", 3]]);
  minimum.set("window_days", -Infinity);
  const selection = new Map([
    ["calibration_prior_weight", Infinity],
    ["tie_margin", NaN],
  ]);
  const select = new Map([["measured_cost", minimum]]);
  const assets = new Map([
    [
      "preferences",
      new Map<string, YamlMap>([
        ["selection", selection],
        ["select", select],
      ]),
    ],
  ]);
  const result = calibrationSettings(assets);
  assert.equal(result.minItems, 3);
  assert.equal(result.margin, 1);
  assert.equal(result.prior, 10);
  assert.equal(result.halfLife, 30);
  markDecimal(minimum, "min_items", true);
  assert.equal(calibrationSettings(assets).minItems, 5);
  for (const value of [0, -1, 2.5, Infinity, 2 ** 31]) {
    minimum.set("min_items", value);
    markDecimal(minimum, "min_items", false);
    assert.equal(calibrationSettings(assets).minItems, 5);
  }
});

void test("invalid tier floors refuse selection with a repair action", () => {
  const model = new Map([["id", "test"]]);
  const offer = { model, blocked: new Set<string>(), provider: "pool", group: undefined };
  for (const floor of [undefined, "50", NaN, Infinity]) {
    const floors = new Map<string, YamlValue>(floor === undefined ? [] : [["T3", floor]]);
    assert.throws(
      () => matches("T3", offer, floors),
      pythonRegex("action: set preferences\\.tier_floors\\.T3"),
    );
  }
});
