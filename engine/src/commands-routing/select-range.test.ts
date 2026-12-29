import assert from "node:assert/strict";
import test from "node:test";

import { parseFlags, reviewRangeFlags, type Spec } from "./argv.ts";
import { guarded, handled } from "./types.ts";

const base = "a".repeat(40);
const head = "B".repeat(64);
const flags = () =>
  new Map<string, string | true>([
    ["--base", base],
    ["--head", head],
    ["--ref", "item"],
    ["--implementer", "model"],
  ]);

void test("select preserves SHA spelling and distinguishes absent endpoints from empty ones", () => {
  const input = flags();
  assert.deepEqual(reviewRangeFlags(input), { base, head, final: false });
  input.delete("--base");
  assert.deepEqual(reviewRangeFlags(input), { base: "HEAD", head, final: false });
  input.set("--base", "");
  assert.throws(() => reviewRangeFlags(input), { message: "select review target needs Python" });
});

void test("a final receipt requires both endpoints and rejects revision expressions", () => {
  const input = flags().set("--final-review", true);
  input.delete("--head");
  assert.throws(() => reviewRangeFlags(input), { message: "select review target needs Python" });
  for (const value of [
    "",
    "head",
    "HEAD~1",
    "refs/heads/main",
    "a..b",
    "-q",
    base.slice(1),
    base + "\n",
  ]) {
    input.set("--head", value);
    assert.throws(() => reviewRangeFlags(input), { message: "select review target needs Python" });
  }
  input.set("--head", "HEAD");
  assert.deepEqual(reviewRangeFlags(input), { base, head: "HEAD", final: true });
});

void test("select accepts compatible --plan alongside a review range", () => {
  const input = flags().set("--plan", "p");
  assert.deepEqual(reviewRangeFlags(input), { base, head, final: false });
});

void test("invalid choices refuse before a later valid repetition", () => {
  const spec: Spec = {
    command: "select",
    usage: "usage: orch.py select [options]",
    valued: { "--role": ["reviewer", "implementer"] },
    switches: [],
    required: [],
  };
  for (const value of ["reviewr", "it's", "é\n"]) {
    const result = guarded(() => {
      parseFlags(spec, ["--role", value, "--role", "reviewer"]);
      return handled(0, []);
    });
    assert.equal(result.kind, "handled");
    assert.equal(result.exitCode, 2);
    assert.ok(result.stderr.includes("invalid choice:"));
    assert.ok(result.stderr.includes("valid values: reviewer|implementer"));
    assert.equal(result.stdout, "");
  }
});
