import { strict as assert } from "node:assert";
import { test } from "node:test";

import { sanitizeTrace } from "./sanitize.ts";
import { compareReplay } from "./shadow.ts";

void test("sanitizer drops unknown fields and maps identifiers deterministically", () => {
  const input =
    '{"event":"complete","repo":"private","run_id":"x","note":"private"}\n{"event":"complete","repo":"private","cycle":"x"}\ninvalid\n';
  const result = sanitizeTrace(input);
  assert.equal(result.dropped_rows, 1);
  assert.equal(
    result.jsonl,
    '{"event":"complete","repo":"repo-1","run_id":"run-1"}\n{"event":"complete","repo":"repo-1","cycle":"run-1"}\n',
  );
  assert.deepEqual(sanitizeTrace(input), result);
  assert.throws(
    () => sanitizeTrace(input, { privateTerms: ["REPO-1"] }),
    (error: unknown) => error instanceof Error && error.message === "Private terms matched: 1",
  );
  assert.throws(() => sanitizeTrace(input, { maxBytes: 1 }));
  assert.throws(() => sanitizeTrace(input, { maxLines: 1 }));
});

void test("comparison detects divergence, handles limits and does not mutate input", () => {
  const baseline = [{ id: "a", decision: "land", output: { a: 1, b: 2 }, calls: 1 }];
  const candidate = [{ id: "a", decision: "land", output: { b: 2, a: 1 }, calls: 2 }];
  const original = JSON.stringify([baseline, candidate]);
  assert.equal(compareReplay(baseline, candidate).status, "ok");
  const changed = [{ id: "a", decision: "hold", output: { b: 2, a: 1 }, calls: 2 }];
  const result = compareReplay(baseline, changed, 0);
  assert.equal(result.status, "diverged");
  assert.equal(result.total_diffs, 1);
  assert.equal(result.truncated, true);
  assert.equal(result.resources.calls?.delta, 1);
  assert.equal(result.resources.bytes?.ratio, null);
  assert.equal(JSON.stringify([baseline, candidate]), original);
  assert.throws(() => compareReplay([...baseline, ...baseline], candidate));
});

void test("reports all missing, extra, field and canonical output differences in ID order", () => {
  const baseline = [
    {
      id: "b",
      decision: "land",
      result: "pass",
      outcome: "ok",
      hold: false,
      action: "land",
      output: { n: 1 },
    },
    { id: "a" },
  ];
  const candidate = [
    { id: "c" },
    {
      id: "b",
      decision: "hold",
      result: "fail",
      outcome: "blocked",
      hold: true,
      action: "hold",
      output: { n: 2 },
    },
  ];
  const result = compareReplay(baseline, candidate, 3);
  assert.equal(result.total_diffs, 8);
  assert.equal(result.truncated, true);
  assert.deepEqual(
    result.diffs.map((item) => `${item.id}:${item.field}`),
    ["a:missing", "b:decision", "b:result"],
  );
  const all = compareReplay(baseline, candidate);
  assert.equal(all.diffs[6]?.field, "output");
  assert.equal(all.diffs[7]?.field, "extra");
});

void test("drops unknown events, controls, unsafe slugs and all free text", () => {
  const rows = [
    {
      event: "select-receipt",
      repo: "X",
      ref: "Y",
      host_id: "Z",
      model: "../../private",
      note: "never emit",
      prompt: "never emit",
      path: "/private",
      url: "https://example.invalid",
      worker: "person",
    },
    { event: "unknown", note: "never emit" },
    { event: "complete", repo: "X", outcome: "ok\\nprivate" },
  ];
  const input = rows.map((row) => JSON.stringify(row)).join("\n");
  const snapshot = JSON.stringify(rows);
  const result = sanitizeTrace(input);
  assert.equal(result.dropped_rows, 1);
  assert.equal(
    result.jsonl,
    '{"event":"select-receipt","repo":"repo-1","ref":"ref-1","host_id":"host-1"}\n{"event":"complete","repo":"repo-1"}\n',
  );
  assert.equal(JSON.stringify(rows), snapshot);
});

void test("ledger slices and replay rows are deterministic", async () => {
  const { sliceLedger, buildReplayRows } = await import("./ledger-shadow.ts");
  const ledger =
    '{"event":"complete","outcome":"hold","calls":2}\n\n{"event":"decision","decision":"land"}\n';
  const slice = sliceLedger(ledger, 1, 1);
  assert.equal(slice, '{"event":"decision","decision":"land"}');
  const clean = sanitizeTrace(ledger).jsonl;
  const rows = buildReplayRows(clean);
  assert.deepEqual(rows, buildReplayRows(clean));
  assert.equal(rows[0]?.hold, true);
  assert.equal(rows[1]?.hold, false);
  assert.equal(rows[0].calls, 2);
  assert.throws(() => sliceLedger(ledger, -1, 1));
});
