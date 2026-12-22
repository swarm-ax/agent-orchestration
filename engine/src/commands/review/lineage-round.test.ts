// Literal cases for cross-PR lineage in a review round (cases.md "Lineage wiring": LW1-LW7): the first
// round's start, the notice, the certify decision and a write that fails without blocking the round.
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { LineageStart, ObservedBlob, StateStore } from "../../state-store/entry.ts";
import {
  certifyRound,
  lineageNotice,
  seededRound,
  uncertified,
  validateNewRound,
} from "./entry.ts";
import type { CapHooks, CertifyInput, CertifyPorts, Row } from "./entry.ts";

const sha = (char: string) => char.repeat(40);
const [A, B] = [sha("a"), sha("b")];
const options: Row = { max_rounds: 3, on_cap: "ask", post_cap_fix_review: "never" };
const row: Row = {
  event: "review-round",
  run_id: "r9",
  repo: "x",
  ref: "main",
  base: A,
  head: B,
  dirty: false,
  result: "clean",
  finding_classes: null,
};
const inherited = (depth: number): LineageStart => ({
  status: "lineage",
  lineageId: "~".padEnd(33, "0"),
  depth,
  epoch: 0,
  version: depth + 1,
  round: 1,
  scopeRatchet: depth >= 1,
});
const none: LineageStart = {
  status: "no-lineage",
  reason: "state-store-unavailable",
  detail: "the state store could not be opened",
  depth: 0,
  version: 1,
  round: 1,
  scopeRatchet: false,
};

function hooksWith(rounds: Row[], decision: Row, start?: () => LineageStart): CapHooks {
  const retry = () => "<retry>";
  return {
    retry,
    capCommand: () => "<cap>",
    patch: {
      patchId: () => ({ patch: ["sha1", "ab"] }),
      observe: (shown) => ({ source: "checkout", supplied: shown.base }),
      compare: () => ({ kind: "patch-changed" }),
      retry,
    },
    hygieneDelta: () => false,
    roundPolicy: () => ({}),
    history: () => ({ rounds, decision, final: {}, snapshots: [] }),
    correctionPolicy: (given) => given,
    unresolvedSlot: () => false,
    prCoordinates: () => undefined,
    capAction: () => "<capAction>",
    replayCycle: () => "no cycle",
    validateCycle: () => undefined,
    acceptVerdict: () => ({}),
    checkCapRebase: () => ({}),
    selectedReview: () => true,
    updatedRangeAction: () => "<updated>",
    capRuns: () => new Set<string>(),
    ...(start === undefined ? {} : { lineageStart: start }),
  };
}

function counting(start: LineageStart) {
  const counter = { calls: 0 };
  return { counter, start: () => (counter.calls++, start) };
}

void test("the first round starts at the inherited depth; a root or no lineage keeps Python's row (LW1, LW2)", () => {
  assert.deepEqual(seededRound(row, inherited(2)), { ...row, lineage_depth: 2 });
  assert.equal(seededRound(row, inherited(0)), row);
  assert.equal(seededRound(row, none), row);
  assert.equal(seededRound(row, undefined), row);
  // An inherited depth replaces one the row already holds, so the round and the pack agree.
  assert.deepEqual(seededRound({ ...row, lineage_depth: 5 }, inherited(1)).lineage_depth, 1);
  const plain = validateNewRound(row, options, undefined, hooksWith([], {}));
  for (const start of [none, inherited(0)]) {
    const { counter, start: port } = counting(start);
    const step = validateNewRound(row, options, undefined, hooksWith([], {}, port));
    assert.equal(counter.calls, 1);
    assert.ok(step.kind === "cap" && plain.kind === "cap");
    assert.deepEqual(step.row, plain.row);
    assert.equal(step.start, start);
  }
  const { counter, start: port } = counting(inherited(3));
  const step = validateNewRound(
    { ...row, delta_from: A },
    options,
    undefined,
    hooksWith([], {}, port),
  );
  assert.equal(counter.calls, 1);
  assert.ok(step.kind === "cap");
  assert.equal(step.row.lineage_depth, 3);
});

void test("later rounds and cap decisions never read the lineage store again (LW3)", () => {
  const earlier = { run_id: "r1", ref: "main", charge_v1: 1, result: "findings", lineage_depth: 2 };
  const { counter, start } = counting(inherited(4));
  const later = validateNewRound(row, options, undefined, hooksWith([earlier], {}, start));
  assert.equal(counter.calls, 0);
  assert.ok(later.kind === "cap" && later.start === undefined);
  // annotate_round builds on the first round's depth, as Python does.
  assert.equal(later.row.lineage_depth, 2);
  const resolving = validateNewRound(
    { ...row, resolves: ["r1"] },
    options,
    undefined,
    hooksWith([earlier], {}, start),
  );
  assert.ok(resolving.kind === "cap");
  assert.equal(resolving.row.lineage_depth, 3);
  const decision = { decision: "close-and-redesign", worker_run: "r9", base: A, head: B };
  validateNewRound(row, options, { base: A, head: B }, hooksWith([], decision, start));
  assert.equal(counter.calls, 0);
  const capped = { ...options, max_rounds: 1 };
  validateNewRound(row, capped, undefined, hooksWith([earlier], {}, start));
  assert.equal(counter.calls, 0);
});

void test("a PR without cross-PR lineage says why once, and only then (LW2)", () => {
  assert.equal(
    lineageNotice(none),
    "lineage: v1 r1 without cross-PR lineage (state-store-unavailable): the state store could not be opened",
  );
  assert.equal(lineageNotice(inherited(0)), undefined);
  assert.equal(lineageNotice(inherited(2)), undefined);
  assert.equal(lineageNotice(undefined), undefined);
});

const clean: CertifyInput = {
  repo: "owner/repo",
  prRef: "7",
  row,
  outcome: "clean",
  replayed: false,
  rows: [[0, row]],
};

void test("only a clean, clean-tree, fully covered first-time round at a full head certifies (LW4, LW5)", () => {
  assert.equal(uncertified(clean), undefined);
  const cases: [Partial<CertifyInput>, string][] = [
    [{ replayed: true }, "a replayed run ID"],
    [{ outcome: "nonblocking" }, "findings"],
    [{ outcome: "continue" }, "findings"],
    [{ row: { ...row, cap_decision: "land" } }, "a cap decision"],
    [{ row: { ...row, dirty: true } }, "a dirty tree"],
    [{ row: { ...row, dirty: null } }, "a dirty tree"],
    [{ row: { ...row, head: B.slice(0, 12) } }, "a short head"],
    [{ row: { ...row, head: B.toUpperCase() } }, "a short head"],
    [{ row: { ...row, head: 7 } }, "a short head"],
    [{ row: { ...row, base: "" } }, "no base"],
    [{ row: { ...row, base: 7 } }, "no base"],
    [{ rows: [] }, "partial coverage"],
    [
      { row: { ...row, delta_from: sha("c") }, rows: [[0, { ...row, delta_from: sha("c") }]] },
      "partial coverage",
    ],
  ];
  for (const [change, why] of cases) assert.equal(uncertified({ ...clean, ...change }), why, why);
  // The caller's coverage evidence decides: an invalid review, and an unverified range-diff.
  assert.equal(uncertified({ ...clean, coverage: { errors: [0] } }), "partial coverage");
  const full = { ...row, head: sha("c") };
  const moved = { ...row, scope: "range-diff", old_base: sha("d"), old_head: sha("e") };
  const rebased = {
    ...clean,
    row: moved,
    rows: [
      [0, full],
      [1, moved],
    ] as const,
  };
  assert.equal(uncertified(rebased), "partial coverage");
  assert.equal(uncertified({ ...rebased, coverage: { verifiedRangeDiffs: true } }), undefined);
});

const blob = (path: string, char: string): ObservedBlob => ({
  path,
  blobSha: sha(char),
  depsFingerprint: char.repeat(64),
});

/** A store whose transaction runs `fn` over a recording database, failing at insert `failAt`. */
function fakeStore(failAt = -1) {
  const seen = { tx: 0, inserts: [] as unknown[][], closed: 0, committed: [] as unknown[][] };
  const db = {
    prepare: () => ({
      run: (...values: unknown[]) => {
        if (seen.inserts.length === failAt) throw new Error("disk I/O error");
        seen.inserts.push(values);
      },
    }),
  } as unknown as DatabaseSync;
  const store: StateStore = {
    db,
    path: "/state.sqlite",
    read: (fn) => fn(db),
    tx: (fn) => {
      seen.tx++;
      const before = seen.inserts.length;
      try {
        const result = fn(db);
        seen.committed.push(...seen.inserts.slice(before));
        return result;
      } catch (error) {
        seen.inserts.length = before;
        throw error;
      }
    },
    close: () => {
      seen.closed++;
    },
  };
  return { seen, store };
}

function ports(store: StateStore, overrides: Partial<CertifyPorts> = {}) {
  const asked: string[] = [];
  const given: CertifyPorts = {
    writer: () => (asked.push("writer"), { ok: true, store }),
    observe: (base, head) => (
      asked.push(`observe ${base} ${head}`),
      [blob("a.ts", "1"), blob("b.ts", "2")]
    ),
    nowMs: () => 1234,
    ...overrides,
  };
  return { asked, given };
}

void test("a clean round records every observed blob as pending in one transaction (LW4)", () => {
  const { seen, store } = fakeStore();
  const { asked, given } = ports(store);
  assert.deepEqual(certifyRound(clean, given), { kind: "certified", paths: ["a.ts", "b.ts"] });
  assert.deepEqual(asked, ["writer", `observe ${A} ${B}`]);
  assert.equal(seen.tx, 1);
  assert.equal(seen.closed, 1);
  assert.deepEqual(
    seen.committed.map((values) => [values[2], values[5], values[6]]),
    [
      ["a.ts", `${B}?`, 1234],
      ["b.ts", `${B}?`, 1234],
    ],
  );
});

void test("a round that may not certify writes nothing; degraded access only skips (LW5)", () => {
  const { seen, store } = fakeStore();
  const { asked, given } = ports(store);
  assert.deepEqual(certifyRound({ ...clean, outcome: "nonblocking" }, given), {
    kind: "skipped",
    why: "findings",
  });
  assert.deepEqual(asked, []);
  const refused = ports(store, {
    writer: () => ({ ok: false, reason: "daemon-disabled", detail: "AO_NO_DAEMON=1 turns it off" }),
  });
  assert.deepEqual(certifyRound(clean, refused.given), {
    kind: "skipped",
    why: "daemon-disabled: AO_NO_DAEMON=1 turns it off",
  });
  assert.deepEqual(refused.asked, []);
  assert.equal(seen.tx, 0);
});

void test("a failed certification warns, never throws and never certifies part of the round (LW6)", () => {
  const failing = (what: string) => () => {
    throw new Error(`${what} failed`);
  };
  const cases: [string, Partial<CertifyPorts>, number][] = [
    ["the store cannot be opened", { writer: failing("open") }, -1],
    ["git cannot be read", { observe: failing("observe") }, -1],
    ["the clock fails", { nowMs: failing("clock") }, -1],
    ["the second insert fails", {}, 1],
  ];
  for (const [name, overrides, failAt] of cases) {
    const { seen, store } = fakeStore(failAt);
    const outcome = certifyRound(clean, ports(store, overrides).given);
    assert.equal(outcome.kind, "warning", name);
    assert.ok(outcome.message.startsWith("certified blobs not recorded ("), name);
    assert.ok(outcome.message.includes("); the round stands"), name);
    assert.ok(outcome.message.includes("check or rebuild the state store"), name);
    assert.deepEqual(seen.committed, [], name);
  }
  const { store } = fakeStore();
  const shut = { ...store, close: failing("close") };
  assert.deepEqual(certifyRound(clean, ports(shut).given), {
    kind: "certified",
    paths: ["a.ts", "b.ts"],
  });
  const odd = certifyRound({ ...clean, rows: [[0, { ...row, base: [A] }]] }, ports(store).given);
  assert.notEqual(odd.kind, "certified");
});
