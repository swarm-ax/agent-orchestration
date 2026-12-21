import assert from "node:assert/strict";
import { test } from "node:test";

import { POLICY_KEYS, loadPolicy, parsePolicyLines, policyDecision, pyRepr } from "./entry.ts";

const files = (map: Record<string, string>) => (file: string) => {
  const text = map[file];
  return text === undefined ? undefined : new TextEncoder().encode(text);
};

void test("quotes strings like Python repr", () => {
  assert.equal(pyRepr("plain"), "'plain'");
  assert.equal(pyRepr("it's"), `"it's"`);
  assert.equal(pyRepr(`it's "x"`), `'it\\'s "x"'`);
  assert.equal(
    pyRepr("a\tb\\c\u00a0\u200b\u{1f600}\u{e0001}"),
    "'a\\tb\\\\c\\xa0\\u200b\u{1f600}\\U000e0001'",
  );
});

void test("runs typed field checks after the structural parse", () => {
  const read = files({ ".agents/orchestration.md": "- Publish-mode: sometimes\n- PR: template\n" });
  const check = (key: string, value: string) =>
    key === "Publish-mode" && value !== "ready+hold" ? [`${key}: invalid value '${value}'`] : [];
  const policy = loadPolicy("/repo", read, check);
  assert.deepEqual(policy.errors, ["Publish-mode: invalid value 'sometimes'"]);
  assert.deepEqual([...policy.invalidFields], ["Publish-mode"]);
  assert.equal(
    policyDecision(policy, "orch.py policy --check").line,
    "action: edit .agents/orchestration.md: set Publish-mode to draft+hold, ready+hold, or queue-on-publish; then run orch.py policy --check",
  );
});

void test("lists every key under full output", () => {
  const policy = parsePolicyLines(["- Nope: x"], true);
  assert.equal(policy.errors[0]?.split(", ").length, POLICY_KEYS.length - 1);
  assert.equal(
    policyDecision(loadPolicy("/repo", files({})), "").line,
    "ok: no policy found (defaults apply)",
  );
});
