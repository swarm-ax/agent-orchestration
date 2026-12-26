import assert from "node:assert/strict";
import { test } from "node:test";

import { loadAssets } from "../core/assets.ts";
import { backlogPreferences, issueFields, priorityConfig } from "./config.ts";
import { UnsupportedBacklog } from "./identity.ts";

const load = (text: string) => {
  const loaded = loadAssets("assets.yaml", () => new TextEncoder().encode(text));
  assert.equal(loaded.ok, true);
  return loaded.assets;
};

void test("priority bands accept safe integers and float tokens while stopping unsafe integers", () => {
  const safe = 9007199254740991;
  assert.deepEqual(priorityConfig("", `{"thresholds":{"P0":${safe}}}`).thresholds, {
    P0: safe,
    P1: 10,
    P2: 5,
  });
  const local = "preferences: {priority: {thresholds: {P0: 9007199254740993}}}";
  assert.throws(() => priorityConfig(local), UnsupportedBacklog);
  assert.throws(
    () => priorityConfig("", '{"thresholds":{"P0":9007199254740993}}'),
    UnsupportedBacklog,
  );
  assert.throws(
    () => priorityConfig("", '{"thresholds":{"P0":9007199254740992,"P1":9007199254740993}}'),
    UnsupportedBacklog,
  );
  assert.equal(
    priorityConfig("", '{"thresholds":{"P0":9007199254740993.0}}').thresholds.P0,
    9007199254740992,
  );
  assert.equal(
    priorityConfig("", '{"thresholds":{"P0":9.007199254740993e15}}').thresholds.P0,
    9007199254740992,
  );
  assert.equal(priorityConfig("", '{"skill_reach":4e0}').enabled, false);
  assert.equal(priorityConfig("", '{"skill_reach":4}').skillReach, 4);
  assert.equal(priorityConfig("", '{"thresholds":null}').enabled, false);
  assert.deepEqual(priorityConfig("", '{"default_reach":"skill","thresholds":{"P0":1e100}}'), {
    ...priorityConfig(),
    enabled: false,
  });
});

void test("weight validation stops unsafe integer spellings before rescaling", () => {
  const weight = (literal: string) => `preferences: {backlog: {weights: {recurrence: ${literal}}}}`;
  const safe = "9007199254740991";
  assert.equal(backlogPreferences(weight(safe)).weights.recurrence, Number(safe));
  const outOfRange = BigInt(Number.MAX_VALUE) + 1n;
  assert.throws(() => backlogPreferences(weight(String(outOfRange))), UnsupportedBacklog);
  assert.equal(backlogPreferences(weight(`${outOfRange}.0`)).weights.recurrence, 1e100);
  assert.throws(() => backlogPreferences(weight("9007199254740993")), UnsupportedBacklog);
});

const decimals =
  "preferences: {priority: {skill_reach: 4.0}, backlog: {auto_signal_threshold: 5.0}, board: {forge_cache_ttl_seconds: 0.0, forge_batch_size: 7.0}}";

void test("both config APIs require original text and keep integer-only defaults for decimals", () => {
  const mapped = load(decimals);
  assert.throws(() => {
    Reflect.apply(priorityConfig, undefined, [mapped]);
  }, UnsupportedBacklog);
  assert.throws(() => {
    Reflect.apply(backlogPreferences, undefined, [mapped]);
  }, UnsupportedBacklog);
  assert.throws(() => {
    Reflect.apply(priorityConfig, undefined, ["", new Map([["skill_reach", 4]])]);
  }, UnsupportedBacklog);
  const priority = priorityConfig(decimals);
  assert.equal(priority.enabled, false);
  assert.equal(priority.skillReach, 2);
  assert.deepEqual(backlogPreferences(decimals), backlogPreferences());
  const integers =
    "preferences: {priority: {skill_reach: 4}, backlog: {auto_signal_threshold: 5}, board: {forge_cache_ttl_seconds: 0, forge_batch_size: 7}}";
  assert.equal(priorityConfig(integers).skillReach, 4);
  const prefs = backlogPreferences(integers);
  assert.deepEqual([prefs.threshold, prefs.forgeCacheTtlSeconds, prefs.forgeBatchSize], [5, 0, 7]);
});

void test("recognized Unicode metadata labels are unsupported before scoring", () => {
  for (const label of ["Recurſ", "Prıority", "Prİority"])
    assert.throws(() => issueFields(`Effort: M\n${label}: by-design`), UnsupportedBacklog);
});
