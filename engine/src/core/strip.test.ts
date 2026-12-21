// Interior whitespace runs (#1438 cases 1-6): each input is 1M characters, so a
// backtracking strip or terminator regex would not finish; the assertions check results.
import assert from "node:assert/strict";
import { test } from "node:test";

import { assetsPath, loadPolicy, parsePolicyLines } from "./entry.ts";
import { strip } from "./yaml.ts";

const run = " ".repeat(1_000_000);
const bytes = (text: string) => new TextEncoder().encode(text);

void test("strips long interior whitespace runs in linear time", () => {
  assert.equal(strip(`  a${run}b \t`), `a${run}b`);
  assert.equal(strip(`a${run}`), "a");
  assert.equal(strip(run), "");
});

void test("parses policy lines with long interior whitespace runs", () => {
  const read = (file: string) =>
    file === ".agents/orchestration.md" ? bytes(`- PR: a${run}b\n`) : undefined;
  assert.deepEqual([...loadPolicy("/repo", read).fields], [["PR", `a${run}b`]]);
  assert.deepEqual(parsePolicyLines([`- PR: a${run}b`]).errors, []);
  assert.deepEqual(parsePolicyLines([`a${run}b`]).errors, []);
  const unknown = parsePolicyLines([`- P${run}R: x`]).errors[0] ?? "";
  assert.ok(unknown.startsWith(`unknown policy key 'P${run}R' (expected one of: Skill-version,`));
});

void test("splits unsplit multi-line elements before matching keys", () => {
  assert.deepEqual(parsePolicyLines([`-${run}\n:`]).errors, [
    "malformed policy line (expected '- Key: value'): -",
    "non-bullet line in policy section (expected '- Key: value'): :",
  ]);
  assert.deepEqual(
    [...parsePolicyLines(["- PR: a\n- Land: b", ""]).fields],
    [
      ["PR", "a"],
      ["Land", "b"],
    ],
  );
});

void test("resolves the assets path for a home with a long separator run", () => {
  const home = `${"/".repeat(1_000_000)}a`;
  assert.equal(assetsPath({}, home), `${home}/.config/agent-orchestration/assets.yaml`);
  assert.equal(assetsPath({}, "/home/u///"), "/home/u/.config/agent-orchestration/assets.yaml");
});
