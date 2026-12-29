// `_orch_command` keeps the canonical forge URL that `--ref` named (#1591): a `--ref` argument equal
// to the URL's ledger key is printed as the URL again, so a suggested command reaches the same item.
import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanRef } from "../../projection/clean-ref.ts";
import { orchCommand } from "./entry.ts";

const URL = "https://github.com/example/project/pull/123";
const KEY = "https:-github.com-example-project-pull-123";

void test("a --ref equal to the URL's ledger key prints the URL (Python test_command_restores...)", () => {
  assert.equal(cleanRef(URL), KEY);
  for (const command of ["land-check", "review-round", "dispatch-check"]) {
    const result = orchCommand({ ref: URL }, command, ["--ref", KEY], []);
    assert.equal(result, `orch.py ${command} --ref ${URL}`);
    assert.ok(!result.includes("https:-"), result);
  }
});

void test("only a value right after --ref that equals the ledger key changes", () => {
  const args = [KEY, "--ref", "PR-7", "--ref", KEY, "--evidence", KEY, "--ref"];
  assert.equal(
    orchCommand({ ref: URL }, "review-round", args, []),
    `orch.py review-round ${KEY} --ref PR-7 --ref ${URL} --evidence ${KEY} --ref`,
  );
  assert.equal(
    orchCommand({ ref: URL }, "review-round", ["--ref", "--ref", KEY], []),
    `orch.py review-round --ref --ref ${URL}`,
  );
});

void test("a ref without :// or that is not a string leaves the arguments alone", () => {
  const plain = "github.com/example/project/pull/123";
  const key = cleanRef(plain) ?? "";
  assert.equal(
    orchCommand({ ref: plain }, "land-check", ["--ref", key], []),
    `orch.py land-check --ref ${key}`,
  );
  // With no URL to restore, a flattened key is never printed back to an agent.
  for (const ref of [undefined, null, 7, ""])
    assert.equal(
      orchCommand({ ref }, "land-check", ["--ref", KEY], []),
      "orch.py land-check --ref '<PR-or-issue-URL>'",
    );
});

void test("the URL is restored before the preserved options are added", () => {
  const a = { ref: URL, ledger: "l.jsonl", current_harness: "codex" };
  assert.equal(
    orchCommand(a, "review-round", ["--ref", KEY], ["ref", "ledger"]),
    `orch.py --harness codex review-round --ref ${URL} --ref ${URL} --ledger l.jsonl`,
  );
});

void test("a path-like URL ref uses its last segment as the key, as _clean_ref does", () => {
  const ref = "c://host/item-9/";
  assert.equal(cleanRef(ref), "item-9");
  assert.equal(
    orchCommand({ ref }, "land-check", ["--ref", "item-9"], []),
    `orch.py land-check --ref c://host/item-9/`,
  );
});
