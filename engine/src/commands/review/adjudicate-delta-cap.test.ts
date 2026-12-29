// Unit tests for --adjudicate (adjudicate.ts) and deltaBlocksCapLanding (new-round.ts).
// Pure, 0 child processes, 0 Python calls.
import assert from "node:assert/strict";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { reconcileAdjudicatedVerdict } from "../../review-budget/verdict-reconcile.ts";
import {
  ADJUDICATION_EVENT,
  ADJUDICATION_EXAMPLE,
  buildAdjudicationEmission,
  parseAdjudicationSpecs,
  prepareAdjudications,
  verifyProofs,
} from "./adjudicate.ts";
import { deltaBlocksCapLanding } from "./new-round.ts";
import type { Row } from "./projection.ts";
import type { Git } from "./refs.ts";
import { Defer } from "./report-text.ts";

const A = "1".repeat(40);
const B = "2".repeat(40);
const C = "3".repeat(40);

const SPEC = {
  finding_id: "F1",
  original_class: "security",
  adjudicated_class: "accepted-risk",
  reason_code: "unreachable_guard",
  evidence_ref: "src/app.ts:2",
  note: "Guard rejects untrusted input",
};

function fakeGit(commit: string, blobs: Readonly<Record<string, string>>): Git {
  return (args, input) => {
    assert.deepEqual(args, ["cat-file", "--batch"]);
    const queries = new TextDecoder()
      .decode(input ?? new Uint8Array())
      .split("\n")
      .filter(Boolean);
    const chunks: string[] = [];
    for (const q of queries) {
      if (q === commit) {
        const body = "tree 0000000000000000000000000000000000000000\n";
        chunks.push(`${commit} commit ${Buffer.byteLength(body)}\n${body}\n`);
      } else if (q.startsWith(`${commit}:`)) {
        const path = q.slice(commit.length + 1);
        const text = blobs[path];
        if (text === undefined) chunks.push(`${q} missing\n`);
        else chunks.push(`${"a".repeat(40)} blob ${Buffer.byteLength(text)}\n${text}\n`);
      } else {
        chunks.push(`${q} missing\n`);
      }
    }
    const stdout = chunks.join("");
    const stdoutBytes = Buffer.from(stdout, "utf8");
    return { code: 0, stdout, stdoutBytes, text: stdout, stderr: "" };
  };
}

void test("parseAdjudicationSpecs validates schema, duplicate keys, duplicates, and fields", () => {
  const one = parseAdjudicationSpecs([JSON.stringify(SPEC)]);
  assert.equal(one.length, 1);
  assert.equal(one[0]?.finding_id, "F1");

  const two = parseAdjudicationSpecs([
    JSON.stringify([SPEC, { ...SPEC, finding_id: "F2", adjudicated_class: "follow-up" }]),
  ]);
  assert.equal(two.length, 2);

  const badInputs: string[] = [
    "",
    "not json",
    "[]",
    "{}",
    JSON.stringify({ ...SPEC, actor_role: "owner" }),
    JSON.stringify({ ...SPEC, reason_code: "guess" }),
    JSON.stringify({ ...SPEC, adjudicated_class: "security" }),
    JSON.stringify({ ...SPEC, note: "too short" }),
    JSON.stringify({ ...SPEC, note: "has\nnewline in note" }),
    JSON.stringify({ ...SPEC, extra: "nope" }),
    JSON.stringify([SPEC, SPEC]),
    '{"finding_id":"F1","finding_id":"F1","original_class":"security","adjudicated_class":"accepted-risk","reason_code":"unreachable_guard","evidence_ref":"src/app.ts:1","note":"Guard rejects untrusted input"}',
  ];
  for (const raw of badInputs) {
    assert.throws(
      () => parseAdjudicationSpecs([raw]),
      (err) =>
        err instanceof Error &&
        err.message === `invalid or duplicate disposition; use ${ADJUDICATION_EXAMPLE}`,
      raw,
    );
  }
});

void test("verifyProofs checks commit SHA, path traversal, line bounds, and word-bounded symbols", () => {
  const git = fakeGit(B, {
    "src/app.ts": "line 1\nexport function guard_check() { return true; }\n",
  });
  assert.equal(verifyProofs(git, B, []), true);
  assert.equal(verifyProofs(git, B, ["src/app.ts:1", "src/app.ts:2"]), true);
  assert.equal(verifyProofs(git, B, ["src/app.ts::guard_check"]), true);
  assert.equal(verifyProofs(git, B, ["src/app.ts:3"]), false);
  assert.equal(verifyProofs(git, B, ["src/app.ts::guard"]), false);
  assert.equal(verifyProofs(git, B, ["../src/app.ts:1"]), false);
  assert.equal(verifyProofs(git, B, ["src/missing.ts:1"]), false);
  assert.equal(verifyProofs(git, "not-a-sha", ["src/app.ts:1"]), false);
});

void test("prepareAdjudications enforces ITEMS, author, ci-fail, cap, hard limit, and proofs", () => {
  const git = fakeGit(B, { "src/app.ts": "a\nb\n" });
  const baseRow: Row = {
    repo: "demo/app",
    ref: "PR-1",
    run_id: "rev-1",
    base: A,
    head: B,
    model: "model-b",
    result: "findings",
    finding_classes: { security: 1 },
    items: [{ finding_id: "F1", original_class: "security", original_reach: "real" }],
  };
  const emptySnapshot = { rounds: [], decision: {}, final: {}, snapshots: [] };
  const options: Row = { max_rounds: 3, max_orchestrator_hard_adjudications: 2 };
  const retry = () => "orch.py review-round --ref PR-1";

  const ok = prepareAdjudications({
    values: [JSON.stringify(SPEC)],
    row: baseRow,
    previous: {},
    options,
    snapshot: emptySnapshot,
    authors: new Set(),
    retry,
    git,
  });
  assert.ok(Array.isArray(ok) && ok.length === 1);
  const first = ok[0];
  assert.ok(first !== undefined);
  assert.equal(first.finding_id, "F1");
  assert.match(first.adjudication_id ?? "", pythonRegex(String.raw`^[a-f0-9]{64}\Z`));

  const noItems = prepareAdjudications({
    values: [JSON.stringify(SPEC)],
    row: { ...baseRow, items: undefined },
    previous: {},
    options,
    snapshot: emptySnapshot,
    authors: new Set(),
    retry,
    git,
  });
  assert.ok(typeof noItems === "string" && noItems.includes("use a fresh --from-report"));

  const unknownId = prepareAdjudications({
    values: [JSON.stringify({ ...SPEC, finding_id: "F99" })],
    row: baseRow,
    previous: {},
    options,
    snapshot: emptySnapshot,
    authors: new Set(),
    retry,
    git,
  });
  assert.ok(typeof unknownId === "string" && unknownId.includes("match the original ITEMS entry"));

  const implRefusal = prepareAdjudications({
    values: [JSON.stringify(SPEC)],
    row: baseRow,
    previous: {},
    options,
    snapshot: emptySnapshot,
    authors: new Set(["rev-1"]),
    retry,
    git,
  });
  assert.ok(
    typeof implRefusal === "string" && implRefusal.includes("implementer cannot adjudicate"),
  );

  const ciRefusal = prepareAdjudications({
    values: [JSON.stringify({ ...SPEC, original_class: "ci-fail" })],
    row: {
      ...baseRow,
      finding_classes: { "ci-fail": 1 },
      items: [{ finding_id: "F1", original_class: "ci-fail", original_reach: "ci" }],
    },
    previous: {},
    options,
    snapshot: emptySnapshot,
    authors: new Set(),
    retry,
    git,
  });
  assert.ok(typeof ciRefusal === "string" && ciRefusal.includes("fix ci-fail and rerun CI"));

  const atCap = prepareAdjudications({
    values: [JSON.stringify(SPEC)],
    row: baseRow,
    previous: {},
    options: { ...options, max_rounds: 1 },
    snapshot: emptySnapshot,
    authors: new Set(),
    retry,
    git,
  });
  assert.ok(typeof atCap === "string" && atCap.includes("--needs-owner"));

  const limitHit = prepareAdjudications({
    values: [JSON.stringify(SPEC)],
    row: baseRow,
    previous: {},
    options: { ...options, max_orchestrator_hard_adjudications: 1 },
    snapshot: {
      ...emptySnapshot,
      rounds: [
        {
          run_id: "prev",
          _adjudications: [
            { adjudication_id: "prior-1", original_class: "security", actor_role: "orchestrator" },
          ],
        },
      ],
    },
    authors: new Set(),
    retry,
    git,
  });
  assert.ok(typeof limitHit === "string" && limitHit.includes("hard adjudication limit 1 reached"));

  assert.throws(
    () =>
      prepareAdjudications({
        values: [JSON.stringify(SPEC)],
        row: { ...baseRow, repo: 123 },
        previous: {},
        options,
        snapshot: emptySnapshot,
        authors: new Set(),
        retry,
        git,
      }),
    Defer,
  );
});

void test("buildAdjudicationEmission attaches ids, reconciles closed cap verdict, and deduplicates events", () => {
  const outcome: Row = {
    finding_id: "F1",
    original_class: "security",
    original_reach: "real",
    adjudicated_class: "accepted-risk",
    adjudication_id: "a".repeat(64),
  };
  const row: Row = {
    result: "findings",
    finding_classes: { security: 1 },
    items: [{ finding_id: "F1", original_class: "security", original_reach: "real" }],
    cap_cycle: "cyc-1",
    cap_decision: "close-and-redesign",
    carb_state: "redesign_required",
  };
  const options: Row = { after_cap_nonblocking: ["follow-up", "accepted-risk"] };
  const built = buildAdjudicationEmission(
    row,
    [outcome],
    {},
    options,
    "2026-01-01T00:00:00+00:00",
    [],
    reconcileAdjudicatedVerdict,
  );
  assert.deepEqual(built.effective.adjudication_ids, ["a".repeat(64)]);
  assert.equal(built.effective.cap_decision, "land");
  assert.equal(built.effective.carb_state, "landed_review");
  assert.equal(built.events.length, 1);
  assert.equal(built.events[0]?.event, ADJUDICATION_EVENT);

  const deduped = buildAdjudicationEmission(
    row,
    [outcome],
    {},
    options,
    "2026-01-01T00:00:00+00:00",
    [{ event: ADJUDICATION_EVENT, data: outcome }],
  );
  assert.equal(deduped.events.length, 0);
});

void test("deltaBlocksCapLanding matches orch_review_carb.delta_blocks_cap_landing", () => {
  const fullRound: Row = { base: A, head: B, dirty: false, result: "clean", role: "reviewer" };
  const deltaRound: Row = {
    base: A,
    head: C,
    delta_from: B,
    dirty: false,
    result: "clean",
    role: "reviewer",
  };
  // Non-delta never blocks
  assert.equal(deltaBlocksCapLanding(fullRound, [fullRound], [A, B]), false);
  // Missing observed base/head blocks
  assert.equal(deltaBlocksCapLanding(deltaRound, [fullRound, deltaRound], [undefined, C]), true);
  assert.equal(deltaBlocksCapLanding(deltaRound, [fullRound, deltaRound], [A, ""]), true);
  // Dirty or non-clean delta blocks
  assert.equal(
    deltaBlocksCapLanding({ ...deltaRound, dirty: true }, [fullRound, deltaRound], [A, C]),
    true,
  );
  assert.equal(
    deltaBlocksCapLanding({ ...deltaRound, result: "findings" }, [fullRound, deltaRound], [A, C]),
    true,
  );
  // Delta-only coverage (no full base..B review) blocks
  assert.equal(deltaBlocksCapLanding(deltaRound, [deltaRound], [A, C]), true);
  // Implementer predecessor does not provide full coverage -> blocks
  assert.equal(
    deltaBlocksCapLanding(deltaRound, [{ ...fullRound, role: "implementer" }, deltaRound], [A, C]),
    true,
  );
  // Full coverage + clean delta allows cap landing
  assert.equal(deltaBlocksCapLanding(deltaRound, [fullRound, deltaRound], [A, C]), false);
});
