// `orch_landing_base.wait_checks_config()`: the --wait-checks backoff and budget from the
// environment, as Python 3.14 reads them (each row checked against it).
import assert from "node:assert/strict";
import { test } from "node:test";

import { waitChecksConfig } from "./entry.ts";

const NAMES = ["BASE", "MAX", "BUDGET"].map((name) => `AO_WAIT_CHECKS_${name}_SECONDS`);
/** Every variable set to `value`. */
const all = (value: string) => Object.fromEntries(NAMES.map((name) => [name, value]));

void test("wait_checks_config: the defaults, and each value clamped to its bounds", () => {
  assert.deepEqual(waitChecksConfig({}), [5, 30, 600]);
  assert.deepEqual(waitChecksConfig({ [NAMES[0] ?? ""]: "1" }), [1, 30, 600]);
  // The ceiling's floor is the base.
  assert.deepEqual(
    waitChecksConfig({ [NAMES[0] ?? ""]: "40", [NAMES[1] ?? ""]: "2" }),
    [40, 40, 600],
  );
  for (const [value, expected] of [
    ["7", [7, 7, 7]],
    [" 2.5 ", [2.5, 2.5, 2.5]],
    ["\t4\n", [4, 4, 4]],
    ["1_0", [10, 10, 10]],
    ["1e1", [10, 10, 10]],
    ["+.5", [0.5, 0.5, 0.5]],
    ["5.", [5, 5, 5]],
    ["-1", [0.005, 0.005, 0.01]],
    ["inf", [60, 120, 3600]],
    ["-Infinity", [0.005, 0.005, 0.01]],
    ["1e400", [60, 120, 3600]],
    ["1_000.5_0e1_0", [60, 120, 3600]],
    // NaN compares false, so `min(high, nan)` keeps the bound.
    ["nan", [60, 120, 3600]],
    ["NaN", [60, 120, 3600]],
    // A sign does not change it.
    ["-NaN", [60, 120, 3600]],
  ] as const)
    assert.deepEqual(waitChecksConfig(all(value)), expected, value);
});

void test("wait_checks_config: text float() rejects keeps the default", () => {
  for (const value of ["", "1__0", "_1", ".", "0x10", "abc", "1e", "\x1c3\x1f", "1 2"])
    assert.deepEqual(waitChecksConfig(all(value)), [5, 30, 600], JSON.stringify(value));
});

void test("wait_checks_config: Unicode spaces and decimal digits", () => {
  // float() reads other scripts' digits and Unicode spaces.
  assert.deepEqual(waitChecksConfig(all("\u0661")), [1, 1, 1]);
  assert.deepEqual(waitChecksConfig(all("\u30003")), [3, 3, 3]);
  assert.deepEqual(waitChecksConfig(all("𝟜.５")), [4.5, 4.5, 4.5]);
});
