import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecRequest } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { receiptProbe, checkReceiptDeadline } from "./node-target.ts";
import { blankTarget } from "./target-project.ts";

const tip = "a".repeat(40);
const root = "/checkout";
const branch = "main";
const target = { ...blankTarget("origin", null, null), branch, tip };
const env = { cwd: root, env: {}, out: () => undefined };
const answer =
  (status: number, stdout: string): Exec =>
  () => ({
    kind: "exit",
    status,
    stdout: new TextEncoder().encode(stdout),
    stderr: new Uint8Array(),
  });

for (const [name, expected, exec, pass] of [
  ["absence persists", null, answer(1, ""), true],
  ["appears", null, answer(0, tip + "\n"), false],
  ["missing observation", undefined, answer(1, ""), false],
  ["missing observation with forge tip", undefined, answer(0, tip + "\n"), false],
  ["bad exit", null, answer(128, ""), false],
  ["ambiguous absence", null, answer(1, tip), false],
  ["spawn error", null, () => ({ kind: "error", message: "ENOENT" }), false],
  ["timed out", tip, () => ({ kind: "timeout" }), false],
  ["short id", tip, answer(0, tip.slice(0, 8) + "\n"), false],
  ["multiple lines", tip, answer(0, tip + "\n" + tip + "\n"), false],
  ["local differs from forge", "b".repeat(40), answer(0, tip + "\n"), false],
  ["SHA-256", "b".repeat(64), answer(0, "b".repeat(64) + "\n"), true],
] as const satisfies readonly (readonly [string, string | null | undefined, Exec, boolean])[])
  void test(`receipt probe: ${name}`, () => {
    const pinned = expected === undefined ? target : { ...target, receiptLocalTip: expected };
    const check = receiptProbe({ ...env, exec }, root, pinned);
    if (pass) check();
    else assert.throws(check, pythonRegex("changed before writing"));
  });

void test("retries spend the same 500 ms, capped by the command deadline", () => {
  const calls: ExecRequest[] = [];
  let now = 0;
  const clock = { monotonic: () => now };
  const exec: Exec = (request) => {
    calls.push(request);
    now += 0.125;
    return answer(0, tip + "\n")(request);
  };
  const o = { ...env, clock, exec, gitDeadline: () => 0.5 };
  const pinned = { ...target, receiptLocalTip: tip };
  const check = receiptProbe({ ...o, gitDeadline: () => null }, root, pinned);
  check();
  now += 1;
  check();
  check();
  assert.throws(check, pythonRegex("changed before writing"));
  assert.throws(check, pythonRegex("changed before writing"));
  assert.deepEqual(
    calls.map((c) => c.timeoutMs),
    [500, 375, 250, 125],
  );
  now = 0.4375;
  assert.throws(receiptProbe(o, root, pinned), pythonRegex("changed before writing"));
  assert.equal(calls.at(-1)?.timeoutMs, 63);
  assert.throws(() => checkReceiptDeadline(o));
  for (const req of calls) {
    assert.equal(req.file, "git");
    assert.equal(req.cwd, root);
    assert.equal(req.env["GIT_ALLOW_PROTOCOL"], "");
    assert.equal(req.env["GIT_TERMINAL_PROMPT"], "0");
    assert.equal(req.env["GIT_OPTIONAL_LOCKS"], "0");
    assert.equal(req.env["GIT_NO_LAZY_FETCH"], "1");
  }
});
