import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import {
  flags,
  lines,
  receipt,
  rounds,
  runCases,
  sandbox,
  type Case,
  type Fields,
} from "./verdict-harness.process.test.ts";

const identity = { version: 1, kind: "unverified", item_kind: "unknown", item_id: "12", claim: "" };
const dispatch = { reader: "dispatch", current: "same", shadow: "unresolved" };
const cap = (current: string) => ({ ...dispatch, reader: "cap", current });

// Bind a different selection with the frozen writer, then use its rows in a fresh ledger.
function writtenRows(history: Fields[], settings: Record<string, string | null>): Fields[] {
  const base = mkdtempSync("/tmp/dispatch-select-");
  try {
    const old = receipt({
      ref: "#12",
      run_id: "old-1",
      exact_shorthand: true,
      ref_identity: identity,
    });
    const box = sandbox({ name: "writer", ledger: lines(old, ...history) }, base);
    const output = box.python(
      flags({
        "--selection": "old-1",
        "--ref": "#12",
        "--worker-run": "old-run",
        ...settings,
      }),
    );
    assert.ok(output.stdout.includes("advisory: #12 ("), output.stdout + output.stderr);
    const rows = readFileSync(join(box.home, "ledger.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Fields);
    return rows;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const missing = {
  "--provider": null,
  "--model": null,
  "--effort": null,
  "--service-tier": null,
  "--executed-model": "claude-opus-5-5",
};
function writtenSelect(history: Fields[], marks: Fields[]): Fields {
  const row = writtenRows(history, missing).find((entry) => entry.event === "select");
  assert.ok(row);
  assert.equal(row.exact_run, true);
  assert.equal(row.exact_shorthand, true);
  assert.deepEqual(row.ref_shadow, marks);
  return row;
}

function writtenCheck(result: string, settings: Record<string, string | null>): Fields {
  const row = writtenRows([], settings).find((entry) => entry.event === "dispatch-check");
  assert.ok(row);
  assert.equal(row.result, result);
  assert.deepEqual(row.ref_shadow, [dispatch]);
  assert.deepEqual(
    Object.keys(row).sort(),
    [
      "event",
      "harness",
      "host_id",
      "idempotency_key",
      "mismatches",
      "missing",
      "provider",
      "provider_instance",
      "ref",
      "ref_identity",
      "ref_shadow",
      "repo",
      "result",
      "skill_version",
      "ts",
      ...(result === "ok" ? ["effective", "exact_run", "run_id"] : []),
    ].sort(),
  );
  return row;
}

const ok = writtenCheck("ok", {});
const unverified = writtenCheck("unverified", missing);
const mismatch = writtenCheck("mismatch", { "--effort": "low", "--assets": "../home/assets.yaml" });

const own = rounds(1);
const other = rounds(1).map((row) => ({
  ...row,
  run_id: "foreign",
  repo: "other",
  ref: "#12",
  ref_identity: undefined,
}));
const plain = writtenSelect([], [dispatch]);
const same = cap("same");
const distinct = cap("distinct");
const accepted = (name: string, row: Fields): Case => ({
  name,
  ledger: lines(receipt(), row),
  oracleExitCode: 0,
  oracleOutput: pythonRegex("^dispatch-check: ok"),
});
await runCases([
  accepted("old check with exact worker run", ok),
  accepted("old unverified check without worker run", unverified),
  accepted("old mismatch without worker run", mismatch),
  {
    name: "legacy dispatch lifecycle beside a new receipt",
    ledger: lines(
      receipt(),
      plain,
      unverified,
      ...Array.from({ length: 17 }, (_, i) => ({ ...ok, run_id: `turn-${i}` })),
    ),
    oracleExitCode: 0,
  },
  ...[
    { run_id: "sel-1" },
    { run_id: "run-1" },
    { worker_run: "run-1" },
    { exact_run: false },
    { ref: "#13" },
    { ref_identity: { ...identity, item_id: "13" } },
    { repo: "other", ref_identity: { ...identity, claim: "r" } },
    { pinned: true },
    { parent_digest: "old" },
    { ref_shadow: [same, dispatch] },
    { ref_shadow: [{ ...dispatch, extra: true }] },
    { ref_shadow: undefined },
    { role: "reviewer" },
  ].map((over): Case => ({
    name: `defer old check with ${JSON.stringify(over)}`,
    ledger: lines(receipt(), { ...ok, ...over }),
    defers: true,
  })),
  {
    name: "old check at the host cap",
    ledger: lines(receipt(), ok, ...rounds(3)),
    policy: 'Review-options: {"max_rounds": 5}',
    defers: true,
    refused: true,
  },

  accepted("writer dispatch shadow", plain),
  accepted("writer own cap shadow", writtenSelect(own, [same, dispatch])),
  accepted("writer foreign cap shadow", writtenSelect(other, [distinct, dispatch])),
  accepted(
    "writer mixed cap shadows",
    writtenSelect([...own, ...other], [same, distinct, dispatch]),
  ),
  accepted(
    "writer reversed cap shadows",
    writtenSelect([...other, ...own], [distinct, same, dispatch]),
  ),
  accepted("raw repository label", {
    ...plain,
    ref: "o/r#12",
    ref_shadow: undefined,
    exact_shorthand: undefined,
    ref_identity: { ...identity, claim: "o/r" },
  }),
  ...[
    [],
    [same],
    [dispatch, dispatch],
    [dispatch, same],
    [{ ...dispatch, extra: true }],
    [{ ...dispatch, current: "distinct" }],
    [{ ...dispatch, reader: "binding" }],
    [{ ...dispatch, shadow: "same" }],
    [same, same, dispatch],
    null,
  ].map((ref_shadow): Case => ({
    name: `defer unexpected select shadow ${JSON.stringify(ref_shadow)}`,
    ledger: lines(receipt(), { ...plain, ref_shadow }),
    defers: true,
  })),
  ...[
    { exact_run: false },
    { exact_shorthand: false },
    { ref: "12" },
    { ref_identity: undefined },
    { pinned: true },
    { amends: "old" },
  ].map((over): Case => ({
    name: `defer shadow with ${JSON.stringify(over)}`,
    ledger: lines(receipt(), { ...plain, ...over }),
    defers: true,
  })),
  {
    name: "shadow at the host cap",
    ledger: lines(receipt(), plain, ...rounds(3)),
    policy: 'Review-options: {"max_rounds": 5}',
    defers: true,
    refused: true,
  },
]);
