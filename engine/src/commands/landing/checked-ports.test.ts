import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import { landOneCall } from "./compositor-report.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { ForgeEncodingError } from "./forge/errors.ts";
import { recheckLedger } from "./forge/recheck.ts";

void test("a broken revalidation contract ends land-check locally before any ledger write", (t) => {
  const cwd = mkdtempSync(tmpdir() + "/landing-contract-");
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (fail: () => never) =>
    landCheckCmd(
      [
        "--status",
        "--adapter",
        "github",
        "--target",
        "github.com/o/r#7",
        "--receipt",
        "r",
        "--ref",
        "github.com/o/r#7",
        "--risk",
        "low",
        "--repo-dir",
        cwd,
        "--ledger",
        cwd + "/ledger",
      ],
      {
        cwd,
        env: { HOME: cwd, AO_ALLOW_PYTHON: "0" },
        exec: fail,
      },
    );
  const answer = run(() => {
    recheckLedger({ _landing_evidence_revision: 1, _revalidate_ledger_decision: false });
    assert.fail("a ledger recheck requires a revalidator");
  });
  assert.equal(answer.status, "handled", JSON.stringify(answer));
  assert.equal(answer.exitCode, 1);
  const [error, action, end] = answer.stdout.split("\n");
  assert.ok((error ?? "").startsWith("error: "));
  assert.ok((action ?? "").startsWith("action: "));
  assert.equal(end, "");
  assert.equal(answer.stderr, "");
  assert.deepEqual(readdirSync(cwd), []);
  assert.equal(
    run(() => {
      throw new Defer("unported");
    }).status,
    "defer",
  );
});

void test("one-call preserves an already rendered refusal", () => {
  const lines: string[] = [];
  const expected = new ForgeEncodingError("broken input").lines();
  const rc = landOneCall(
    { operation: "merge" },
    { out: (l) => lines.push(l), reviewFix: () => assert.fail() },
    (_, emit) => {
      expected.forEach(emit);
      return 1;
    },
  );
  assert.equal(rc, 1);
  assert.deepEqual(lines, expected);
});
