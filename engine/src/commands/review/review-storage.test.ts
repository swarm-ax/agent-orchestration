import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml } from "../../core/entry.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { ROTATE_BYTES } from "../ledger/store.ts";
import { reviewRotation } from "./entry.ts";
import { Defer } from "./report-text.ts";

/** A host's assets: usage telemetry, a 25 MB rotation and repository aliases. */
export const HOST_ASSETS = `providers:
  - id: lab
preferences:
  ledger:
    usage_enabled: true
    usage_max_rows: 1000000
    usage_source_bytes: 1073741824
    rotate_bytes: 25000000
    repo_aliases:
      old-org/app: new-org/app
`;

const assets = (text: string) => ({
  map: parseYaml(text, { pythonNumerals: true }) as YamlMap,
  text,
});
const ledger = (lines: string) => assets(`preferences:\n  ledger:\n${lines}`);
const rotation = (text: ReturnType<typeof assets>, env: Record<string, string> = {}) =>
  reviewRotation(text, env);

void test("the read-only ledger preferences leave the append as it is; rotate_bytes sets its size", () => {
  assert.equal(rotation(assets(HOST_ASSETS)), 25_000_000);
  assert.equal(rotation(assets("")), ROTATE_BYTES);
  assert.equal(rotation(assets("preferences: {}\n")), ROTATE_BYTES);
  assert.equal(rotation(ledger("    rotate_bytes: 0\n")), 0, "0 never rotates");
  assert.equal(rotation(ledger("    rotate_bytes: 2147483648\n")), 2_147_483_648);
  for (const line of [
    "usage_enabled: false",
    "usage_max_rows: 5",
    "usage_source_bytes: 5",
    "repo_aliases: {a/b: c/d}",
    "retention_enabled: true",
    "retention_days: 30",
    "daily_min_baseline_rows: 3",
    "daily_min_ratio: 0.5",
    "daily_timezone: UTC",
    "friction_default_category: tooling",
    "friction_default_severity: P2",
    "quota_sample_min_minutes: 5",
    "layout: single",
    "index: true",
    "index: false",
    "index_timeout_ms: 5000",
    "index_retry_min_us: 50",
    "index_retry_max_us: 500",
    "index_rebuild_attempts: 2",
  ])
    assert.equal(rotation(ledger(`    ${line}\n`)), ROTATE_BYTES, line);
});

void test("every other ledger preference defers: a closed list of the keys the append reads", () => {
  for (const line of [
    "layout: split",
    "index: 1",
    "index_timeout_ms: 6000",
    "usage_rotate_bytes: 1000",
    "optimistic_attempts: 3",
    "usage_live_seconds: 60",
    "context_unknown_window_ratio: 0.5",
    "session_export_skip_ratio: 0.5",
    "made_up: 1",
    "rotate_bytes: -1",
    "rotate_bytes: x",
    "rotate_bytes: 2.5",
    "rotate_bytes: 25_000_000",
    "index_timeout_ms: 5000.0",
  ])
    assert.throws(() => rotation(ledger(`    ${line}\n`)), Defer, line);
});

void test("nested storage preferences default when ledger is not a mapping", () => {
  for (const text of ["preferences:\n  ledger: x\n", "preferences:\n  ledger: [1]\n"])
    assert.equal(rotation(assets(text)), ROTATE_BYTES, text);
});

void test("a harness overlay of the ledger preferences and an invalid AO_LEDGER_INDEX defer", () => {
  const overlay = "harnesses:\n  cli:\n    preferences:\n      ledger: {rotate_bytes: 9}\n";
  assert.throws(() => rotation(assets(overlay)), Defer);
  const other = "harnesses:\n  cli:\n    preferences:\n      review: {max_rounds: 2}\n";
  assert.equal(rotation(assets(other)), ROTATE_BYTES);
  assert.throws(() => rotation(assets(HOST_ASSETS), { AO_LEDGER_INDEX: "yes" }), Defer);
  for (const value of ["", "0", "1"])
    assert.equal(rotation(assets(HOST_ASSETS), { AO_LEDGER_INDEX: value }), 25_000_000);
});

void test("a `#` in a quoted value on the rotation's line is not a comment: the line defers (rw-r1 F3)", () => {
  // Python reads 0.0 and 2.0 as floats and keeps 2 MiB; the plain-digits check must not stop at `#`.
  for (const value of ["0.0", "2.0", "9"]) {
    const line = `preferences:\n  ledger: {repo_aliases: {a: 'org#x'}, rotate_bytes: ${value}}\n`;
    assert.throws(() => rotation(assets(line)), Defer, value);
    const quoted = `preferences:\n  ledger: {repo_aliases: {a: "org#x"}, rotate_bytes: ${value}}\n`;
    assert.throws(() => rotation(assets(quoted)), Defer, value);
  }
  // A comment after a plain size, and a quoted `#` on another line, still read as Python reads them.
  assert.equal(rotation(ledger("    rotate_bytes: 9 # small\n")), 9);
  assert.equal(rotation(ledger("    repo_aliases: {a: 'org#x'}\n    rotate_bytes: 9\n")), 9);
  // A quote on the rotation's line without a `#` reads as it did.
  assert.equal(
    rotation(assets("preferences:\n  ledger: {repo_aliases: {a: 'org'}, rotate_bytes: 9}\n")),
    9,
  );
});

void test("a `#` before the rotation on its line defers, quoted or not: YAML reads `org#x` as one scalar (rw-r2 R2-1)", () => {
  // Python reads 1.0, 2.0 and 0.0 as floats and keeps 2 MiB; a `#` before them hides them from the
  // plain-digits check, whether it sits in a plain or a quoted scalar.
  for (const value of ["1.0", "2.0", "0.0", "9"])
    for (const alias of ["org#x", "'org#x'", '"org#x"']) {
      const line = `preferences: {ledger: {repo_aliases: {a: ${alias}}, rotate_bytes: ${value}}}\n`;
      assert.throws(() => rotation(assets(line)), Defer, line);
    }
  // A real comment cuts the line: both read `preferences` as text, so no ledger preferences.
  const cut = "preferences: {ledger: {repo_aliases: {a: org #x}, rotate_bytes: 1.0}}\n";
  assert.equal(rotation(assets(cut)), ROTATE_BYTES);
  // A second rotation after a `#` on the line, and a commented-out rotation.
  const twice =
    "preferences: {ledger: {rotate_bytes: 9, repo_aliases: {a: b#c}, rotate_bytes: 1.0}}\n";
  assert.throws(() => rotation(assets(twice)), Defer);
  assert.throws(() => rotation(ledger("    repo_aliases: {} # rotate_bytes: 1.0\n")), Defer);
  // A comment after a plain size reads as Python reads it, with or without a quote in it.
  assert.equal(rotation(ledger("    rotate_bytes: 9 # small\n")), 9);
  assert.equal(rotation(ledger("    rotate_bytes: 9 # it's small\n")), 9);
});
