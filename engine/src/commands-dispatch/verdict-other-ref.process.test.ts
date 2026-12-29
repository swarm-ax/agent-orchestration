import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { runDispatchCheck } from "./entry.ts";
import { flags, lines, receipt, runCases, sandbox } from "./verdict-harness.process.test.ts";

const local = { version: 1, kind: "local", namespace: "r", local_id: "item-7" };
const base = { role: "implementer", ref: "item-7", ref_identity: local };
await runCases([
  {
    name: "local receipt refuses another proven pull request",
    ledger: lines(receipt(base)),
    strictState: true,
    oracleOnlyCache: "selection",
  },
  {
    name: "local receipt refuses despite observed settings",
    ledger: lines(receipt(base)),
    args: flags({ "--effort": "max", "--executed-model": "claude-opus-5-5" }),
    strictState: true,
    oracleOnlyCache: "selection",
  },
  {
    name: "a bound receipt defers",
    ledger: lines(receipt(base), {
      event: "select",
      repo: "r",
      ref: "item-7",
      run_id: "sel-1",
      worker_run: "old",
    }),
    defers: true,
    refused: true,
  },
  {
    name: "a corrected identity defers",
    ledger: lines(receipt(base), { event: "identity-correction", repo: "r", ref: "item-7" }),
    defers: true,
    refused: true,
  },
  {
    name: "an unverified identity defers",
    ledger: lines(receipt({ ...base, ref_identity: { kind: "unverified" } })),
    defers: true,
    refused: true,
  },
  {
    name: "another repository defers",
    ledger: lines(receipt({ ...base, repo: "elsewhere" })),
    defers: true,
    refused: true,
  },
  {
    name: "a linked issue defers",
    ledger: lines(receipt(base), {
      event: "select",
      repo: "r",
      ref: "item-7",
      linked_issues: ["#12"],
    }),
    defers: true,
    refused: true,
  },
  {
    name: "a shadow receipt defers",
    ledger: lines(receipt({ ...base, ref_shadow: {} })),
    defers: true,
    refused: true,
  },
  {
    name: "a single-element event list matches dispatch history string coercion",
    ledger: lines(receipt(base), { event: ["select"], repo: "r", ref: "abc" }),
    refused: true,
  },
]);

await test("the native refusal does not write any files", () => {
  const baseDir = realpathSync(mkdtempSync("/tmp/dispatch-other-ref-"));
  try {
    const box = sandbox(
      { name: "no writes", ledger: lines(receipt(base)), strictState: true },
      baseDir,
    );
    const before = box.state();
    const args = flags();
    const actual = guardDefer(["dispatch-check", ...args], () =>
      runDispatchCheck(args, {
        cwd: box.cwd,
        assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
        repoRoot: box.work,
        env: box.env,
      }),
    );
    assert.deepEqual(actual, {
      status: "handled",
      exitCode: 1,
      stdout: "action: pass the same --ref used for select\n",
      stderr: "",
    });
    assert.deepEqual(box.state(), before);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});
