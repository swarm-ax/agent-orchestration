// The table of code points whose `str.isprintable()` Python's Unicode version decides: the generator
// on small UCD files, the checked-in table's shape, and, with the UCD's DerivedGeneralCategory files
// in AO_UCD_DIR (named DerivedGeneralCategory-<version>.txt), that the table holds their hashes and
// is the generator's output for them. The tests download nothing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  UNSTABLE,
  UNSTABLE_VERSIONS,
} from "../../src/commands/landing/forge/printable-unstable.ts";
import { generate, TABLE, VERSIONS } from "./printable-unstable.ts";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A DerivedGeneralCategory file of `version` listing `lines`. */
const ucd = (version: string, lines: readonly string[]): string =>
  [`# DerivedGeneralCategory-${version}.txt`, "# Date: test", "", ...lines, ""].join("\n");

void test("the generator lists the code points whose printability differs, with each file's hash", () => {
  // U+0378-U+0379 are assigned (Lo) from 15.0 on and U+037A is a letter only in 13.0: one range.
  // U+0380 is a format character in 13.0 and a letter after it; the rest never changes.
  const files = VERSIONS.map((version, index) =>
    ucd(version, [
      "0041..0042    ; Lu # A..B",
      "00AD          ; Cf # SOFT HYPHEN",
      "E000          ; Co # private use",
      ...(index >= 2 ? ["0378..0379    ; Lo # new"] : []),
      ...(index === 0 ? ["037A          ; Lm # gone", "0380 ; Cf"] : ["0380 ; Lo"]),
    ]),
  );
  const table = generate(files);
  assert.ok(table.includes('export const UNSTABLE =\n  "378-37a,380,";\n'), table);
  for (const [index, version] of VERSIONS.entries())
    assert.ok(table.includes(`//   ${version} ${sha256(files[index] ?? "")}\n`), version);
  assert.throws(() => generate(files.slice(1)), /missing 13\.0\.0$/u);
  assert.throws(() => generate([...files.slice(1), "# DerivedAge.txt\n"]), /not a Derived/u);
});

void test("the checked-in table spans every version in sorted ranges and matches local UCD files", (t) => {
  assert.deepEqual(UNSTABLE_VERSIONS, VERSIONS);
  const source = readFileSync(TABLE, "utf8");
  const hashes = new Map(
    [...source.matchAll(/^\/\/ {3}(\S+) ([0-9a-f]{64})$/gmu)].map((match) => [match[1], match[2]]),
  );
  assert.deepEqual([...hashes.keys()], VERSIONS);
  assert.ok(UNSTABLE.endsWith(","));
  let last = -2;
  for (const item of UNSTABLE.slice(0, -1).split(",")) {
    assert.match(item, /^[0-9a-f]+(?:-[0-9a-f]+)?$/u);
    const [low = 0, high = low] = item.split("-").map((hex) => Number.parseInt(hex, 16));
    // Sorted, disjoint and apart: adjacent ranges would have been one.
    assert.ok(last + 1 < low && low <= high && high < 0x110000, item);
    last = high;
  }
  const dir = process.env["AO_UCD_DIR"] ?? "";
  if (dir === "") {
    t.diagnostic("AO_UCD_DIR is unset: the table was not regenerated from UCD files");
    return;
  }
  const files = VERSIONS.map((version) =>
    readFileSync(join(dir, `DerivedGeneralCategory-${version}.txt`), "utf8"),
  );
  for (const [index, version] of VERSIONS.entries())
    assert.equal(sha256(files[index] ?? ""), hashes.get(version), `${version} hash`);
  assert.equal(generate(files), source);
});
