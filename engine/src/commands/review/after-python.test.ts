// L2 of the P1-2/P2-1 design (#617, CRA #1329 P2-1): the lineage of the rows Python appended,
// over a hand-written ledger and a real v4 store. The mark is the ledger's next line position, so a
// rotation keeps it. Only the invocation's repo, ref and run are bridged, a recorded run never
// certifies again, the ref's earlier rows judge the round, a closing review-cap row closes the PR,
// the ledger is read under the reviews lock and released before any store write, and each failure
// is one note. Fail-closed (l2-r1): an author's run, a round with an identity, a ref another
// repository records, and a PR whose lineage already closed certify nothing; a busy lock gives up.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";

import { listRecentPrLineage, openStateStore } from "../../state-store/entry.ts";
import { afterPython, beforePython } from "./after-python.ts";
import type { BridgePorts } from "./after-python.ts";
import type { RoundLineage, Row } from "./entry.ts";
import { boundedLock, underReviewsLock } from "./reviews-lock.ts";

const REPO = "r";
const REF = "v1";
const sha = (char: string) => char.repeat(40);
const [BASE, H1, H2] = [sha("a"), sha("1"), sha("2")];
const FILES = ["lib/b.ts", "src/a.ts"];
const OPTIONS = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
const NOTE = (cause: string) =>
  `lineage: rounds not bridged (${cause}); Python's round stands without cross-PR lineage`;
const UNJUDGED = (cause: string) =>
  `lineage: round not certified (${cause}); Python's round stands without its certified blobs`;

const round = (run: string, head: string, extra: Row = {}): Row => ({
  repo: REPO,
  ref: REF,
  run_id: run,
  event: "review-round",
  role: "reviewer",
  base: BASE,
  head,
  dirty: false,
  evidence: ["e2e-report"],
  result: "clean",
  ...extra,
});
const findings = { result: "findings", finding_classes: { security: 1 } };
const capClose: Row = { event: "review-cap", repo: REPO, ref: REF, decision: "close-and-redesign" };

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "after-python-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = join(root, "ledger.jsonl");
  const stateDb = join(root, "state.sqlite");
  openStateStore(stateDb, { nowMs: 1 }).close();
  const events: string[] = [];
  const warned: string[] = [];
  const writer = () => (
    events.push("open"),
    { ok: true as const, store: openStateStore(stateDb, { nowMs: 1 }) }
  );
  const lineage: RoundLineage = {
    start: () => ({}),
    certify: {
      writer,
      observe: () => FILES.map((path) => ({ path, blobSha: sha("b"), depsFingerprint: "d" })),
      nowMs: () => 5,
    },
    close: {
      writer,
      metrics: () => ({ prodFiles: FILES, allFiles: FILES, prodLoc: 2, effectiveLoc: 2 }),
      nowMs: () => 6,
    },
    warn: (line) => warned.push(line),
  };
  const locks = {
    lock: <T>(path: string, work: () => T): T => {
      events.push(`lock ${basename(path)}`);
      try {
        return work();
      } finally {
        events.push("unlock");
      }
    },
  };
  const ports: BridgePorts = { locks, options: () => OPTIONS, lineage };
  const write = (...rows: Row[]) =>
    writeFileSync(ledger, rows.map((row) => `${JSON.stringify(row)}\n`).join(""), { flag: "a" });
  return { root, ledger, stateDb, events, warned, lineage, ports, write };
}

function store(stateDb: string) {
  const opened = openStateStore(stateDb, { nowMs: 1 });
  try {
    const sql = "SELECT pr_ref, path, verified_head_sha AS v FROM certified_blobs ORDER BY path";
    const certs = opened.db
      .prepare(sql)
      .all()
      .map(({ pr_ref: prRef, path, v }) => [String(prRef), String(path), String(v)]);
    const closed = listRecentPrLineage(opened, REPO, 0).map((entry) => [
      entry.prRef,
      entry.closedHeadSha,
      entry.depth,
    ]);
    return { certs, closed };
  } finally {
    opened.close();
  }
}
const pending = (head: string, prRef = REF) => FILES.map((path) => [prRef, path, `${head}?`]);

void test("the mark is the ledger's next line position, and a missing ledger's is 0", (t) => {
  const { ledger, write, root } = setup(t);
  assert.equal(beforePython(ledger), 0);
  write(round("r1", H1), { event: "select", run_id: "r1" }, round("r2", H1, { ref: "v9" }));
  assert.equal(beforePython(ledger), 3);
  // An ordered ledger is Python's alone to read.
  writeFileSync(join(root, "ledger.jsonl.order"), "");
  assert.equal(beforePython(ledger), undefined);
});

void test("a clean round Python appended certifies under its own keys, read under the lock and written after it", (t) => {
  const { ledger, stateDb, events, warned, ports, write } = setup(t);
  write(round("r0", H1, { ref: "v9" }));
  const mark = beforePython(ledger);
  write(round("r1", H1));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  assert.deepEqual(warned, []);
  assert.deepEqual(events, ["lock ledger.jsonl.reviews.lock.sqlite", "unlock", "open"]);
  assert.deepEqual(store(stateDb).certs, pending(H1));
});

void test("only the invocation's ref and run are bridged; without --run-id no round certifies (l2-r1 F5)", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  const mark = beforePython(ledger);
  write(round("other", H1), round("r1", H1, { ref: "v9" }));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  assert.deepEqual([warned, store(stateDb).certs], [[], []]);
  afterPython(ledger, mark, { repo: REPO, ref: REF }, ports);
  assert.deepEqual([warned, store(stateDb).certs], [[], []]);
});

void test("a recorded run's amend, a findings round and an earlier round's open findings certify nothing", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  write(round("r1", H1));
  let mark = beforePython(ledger);
  write(round("r1", H1, { resolves_added: ["older"] }));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  mark = beforePython(ledger);
  write(round("r2", H2, findings));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r2" }, ports);
  // r3 is clean, but r2's security finding stays open: nothing resolves it.
  mark = beforePython(ledger);
  write(round("r3", H2));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r3" }, ports);
  assert.deepEqual([warned, store(stateDb).certs], [[], []]);
});

void test("a closing review-cap row closes the PR at its certified head, else at its newest round's", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  let mark = beforePython(ledger);
  write(round("r1", H1));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  mark = beforePython(ledger);
  write(round("r2", H2, findings), round("r3", H2, findings), capClose);
  afterPython(ledger, mark, { repo: REPO, ref: REF }, ports);
  assert.deepEqual(warned, []);
  const { certs, closed } = store(stateDb);
  assert.deepEqual(closed, [[REF, H1, 0]]);
  assert.ok(
    certs.every(([, , v]) => String(v).startsWith(`${H1}~`)),
    JSON.stringify(certs),
  );
  // Nothing certified: the review-cap row has no range, so the close takes the newest round's.
  const bare = setup(t);
  const start = beforePython(bare.ledger);
  bare.write(round("r1", H1, findings), round("r2", H2, findings), capClose);
  afterPython(bare.ledger, start, { repo: REPO, ref: REF }, bare.ports);
  assert.deepEqual([bare.warned, store(bare.stateDb).closed], [[], [[REF, H2, 0]]]);
});

void test("a ledger rotated after the mark keeps its positions, so the appended row is still found", (t) => {
  const { root, ledger, stateDb, ports, write } = setup(t);
  write(round("r0", H1, { ref: "v9" }), round("r0", H1, { ref: "v8" }));
  const mark = beforePython(ledger);
  renameSync(ledger, join(root, "ledger.jsonl.archive-0000000000000001"));
  write(round("r1", H1));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  assert.deepEqual(store(stateDb).certs, pending(H1));
});

void test("lineage off reads nothing; each failure prints one fixed note and writes nothing", (t) => {
  const { root, ledger, stateDb, events, warned, ports, write } = setup(t);
  const mark = beforePython(ledger);
  write(round("r1", H1));
  afterPython(
    ledger,
    mark,
    { repo: REPO, ref: REF, runId: "r1" },
    { ...ports, lineage: undefined },
  );
  assert.deepEqual([events, warned], [[], []]);
  afterPython(ledger, undefined, { repo: REPO, ref: REF, runId: "r1" }, ports);
  const options = () => {
    throw new Error("/abs/path\n");
  };
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, { ...ports, options });
  // A row of the ref that is not canonical stops the bridge, as it would stop Python's reader.
  const odd = setup(t);
  const at = beforePython(odd.ledger);
  odd.write(round("r1", H1, { finding_classes: { security: 1.5 } }));
  afterPython(odd.ledger, at, { repo: REPO, ref: REF, runId: "r1" }, odd.ports);
  writeFileSync(join(root, "ledger.jsonl.order"), "");
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  assert.deepEqual(warned, [
    NOTE("the ledger could not be read before Python"),
    UNJUDGED("the review options cannot be read"),
    NOTE("the ledger cannot be read"),
  ]);
  assert.deepEqual(odd.warned, [NOTE("the ledger cannot be read")]);
  assert.deepEqual([store(stateDb).certs, store(odd.stateDb).certs], [[], []]);
});

void test("the ledger is locked at its real path, as Python's recorder locks it", (t) => {
  const { root, stateDb, ports, write } = setup(t);
  const link = join(root, "link");
  symlinkSync(root, link);
  const ledger = join(link, "ledger.jsonl");
  const locked: string[] = [];
  const locks = {
    lock: <T>(path: string, work: () => T): T => (locked.push(path), work()),
  };
  const mark = beforePython(ledger);
  write(round("r1", H1));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, { ...ports, locks });
  assert.deepEqual(locked, [join(realpathSync(root), "ledger.jsonl.reviews.lock.sqlite")]);
  assert.deepEqual(store(stateDb).certs, pending(H1));
});

void test("the ref's earlier self-reviews judge the round, and its review-cap rows do not", (t) => {
  const self: Row = { ...round("s1", H1, findings), event: "self-review" };
  const ranged: Row = { ...capClose, decision: "continue", base: BASE, head: H1 };
  for (const [prior, certs] of [
    [self, []],
    [ranged, pending(H1)],
  ] as const) {
    const { ledger, stateDb, warned, ports, write } = setup(t);
    write(prior);
    const mark = beforePython(ledger);
    write(round("r1", H1));
    afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
    assert.deepEqual([warned, store(stateDb).certs], [[], certs]);
  }
});

void test("the ports' notes print, and a round it cannot judge is one note before the next row", (t) => {
  const { ledger, stateDb, warned, lineage, ports, write } = setup(t);
  const broken = () => {
    throw new Error("/abs/path\n");
  };
  const failing: RoundLineage = {
    ...lineage,
    certify: { ...lineage.certify, writer: broken },
    close: { ...lineage.close, writer: broken },
  };
  let mark = beforePython(ledger);
  write(round("r1", H1), capClose);
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, { ...ports, lineage: failing });
  assert.deepEqual(
    warned.map((line) => line.split(" (")[0]),
    ["certified blobs not recorded", "lineage: redesign close not recorded"],
  );
  assert.deepEqual(store(stateDb).closed, []);
  // A null `_cap_round` stops judging that round only: the review-cap close after it still closes.
  const odd = setup(t);
  mark = beforePython(odd.ledger);
  odd.write(round("r1", H1, { _cap_round: null }), capClose);
  afterPython(odd.ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, odd.ports);
  assert.deepEqual(odd.warned, [NOTE("a round's outcome cannot be judged")]);
  assert.deepEqual(store(odd.stateDb).closed, [[REF, H1, 0]]);
});

void test("an author's run never certifies, whatever repo or ref its complete, select or self-review names (l2-r1 F1)", (t) => {
  const authored: Row[] = [
    { event: "complete", role: "implementer", run_id: "a1", repo: "elsewhere", ref: "v9" },
    { event: "select", run_id: "a2" },
    { event: "complete", role: "orchestrator", worker_run: "a3" },
    { ...round("s1", H1), event: "self-review", worker_run: "a4" },
    { event: "complete", role: "reviewer", run_id: "ok" },
    { event: "select", role: "unknown", run_id: "u" },
  ];
  for (const [run, certs] of [
    ["a1", []],
    ["a2", []],
    ["a3", []],
    ["a4", []],
    ["ok", pending(H1)],
    ["u", pending(H1)],
  ] as const) {
    const { ledger, stateDb, warned, ports, write } = setup(t);
    write(...authored);
    const mark = beforePython(ledger);
    write(round(run, H1));
    afterPython(ledger, mark, { repo: REPO, ref: REF, runId: run }, ports);
    assert.deepEqual([run, warned, store(stateDb).certs], [run, [], certs]);
  }
});

void test("a round with a recorded identity certifies nothing without the independence port (l2-r1 F1)", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  const mark = beforePython(ledger);
  write(round("r1", H1, { implementer: "family-a:model", model: "family-b:model" }));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  assert.deepEqual([warned, store(stateDb).certs], [[], []]);
  // Python's `disqualified_runs` reads only a row with both fields.
  const half = setup(t);
  const at = beforePython(half.ledger);
  half.write(round("r1", H1, { model: "family-b:model" }));
  afterPython(half.ledger, at, { repo: REPO, ref: REF, runId: "r1" }, half.ports);
  assert.deepEqual([half.warned, store(half.stateDb).certs], [[], pending(H1)]);
});

void test("the independence port certifies an identity round it counts, and holds it for another repository (A1b)", (t) => {
  const identity = { implementer: "family-a:model", model: "family-b:model" };
  const judged = (lineage: RoundLineage, ...authors: string[]): BridgePorts => {
    const independence = () => ({ authors: new Set(authors), verifies: () => false });
    return {
      options: () => OPTIONS,
      lineage: { ...lineage, certify: { ...lineage.certify, independence } },
    };
  };
  const counted = setup(t);
  let mark = beforePython(counted.ledger);
  counted.write(round("r1", H1, identity));
  afterPython(counted.ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, judged(counted.lineage));
  assert.deepEqual([counted.warned, store(counted.stateDb).certs], [[], pending(H1)]);
  // Another repository records the ref: the counted round holds; a disqualified one says nothing.
  const { ledger, stateDb, warned, lineage, write } = setup(t);
  mark = beforePython(ledger);
  write(round("r1", H1, identity), { ...round("o1", H2), repo: "other" });
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, judged(lineage, "r1"));
  assert.deepEqual([warned, store(stateDb).certs], [[], []]);
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, judged(lineage));
  const held =
    "lineage: round not certified (another repository records rounds of this ref); Python's round stands without its certified blobs";
  assert.deepEqual([warned, store(stateDb).certs], [[held], []]);
});

void test("another repository's rows of the ref are never bridged, and its rounds hold certification (l2-r1 F2)", (t) => {
  const other = (row: Row): Row => ({ ...row, repo: "other" });
  const { ledger, stateDb, warned, ports, write } = setup(t);
  let mark = beforePython(ledger);
  write(round("r1", H1), other(round("o1", H2)));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "o1" }, ports);
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  const held =
    "lineage: round not certified (another repository records rounds of this ref); Python's round stands without its certified blobs";
  assert.deepEqual([warned, store(stateDb).certs], [[held], []]);
  // r's close takes r's newest round, never the other repository's later one.
  mark = beforePython(ledger);
  write(other(round("o2", sha("4"))), capClose);
  afterPython(ledger, mark, { repo: REPO, ref: REF }, ports);
  assert.deepEqual(store(stateDb).closed, [[REF, H1, 0]]);
});

void test("a certification that resumes after its PR closed writes nothing over the seals (l2-r1 F3)", (t) => {
  const { ledger, stateDb, warned, lineage, ports, write } = setup(t);
  const H3 = sha("3");
  let nested = true;
  const observe: RoundLineage["certify"]["observe"] = (base, head) => {
    if (nested) {
      // A is suspended here, after it read its clean round at H1: B, C and the cap close run.
      nested = false;
      let mark = beforePython(ledger);
      write(round("b", H2));
      afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "b" }, ports);
      mark = beforePython(ledger);
      write(round("c", H3, findings), capClose);
      afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "c" }, ports);
    }
    return lineage.certify.observe(base, head);
  };
  const suspended = { ...ports, lineage: { ...lineage, certify: { ...lineage.certify, observe } } };
  const mark = beforePython(ledger);
  write(round("a", H1));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "a" }, suspended);
  const { certs, closed } = store(stateDb);
  assert.deepEqual([warned, closed], [[], [[REF, H2, 0]]]);
  assert.ok(
    certs.length === FILES.length && certs.every(([, , v]) => String(v).startsWith(`${H2}~`)),
    JSON.stringify(certs),
  );
});

/** The waits add up to the limit, and one more step would have passed it. */
function assertWaited(calls: readonly { arguments: readonly unknown[] }[], limit: number): void {
  const waited = calls.reduce((sum, { arguments: args }) => sum + Number(args[3]), 0);
  assert.ok(waited <= limit && waited > limit - 62.5, String(waited));
}

void test("a reviews lock held past the wait prints one note and certifies nothing (l2-r1 F4)", (t) => {
  const { root, ledger, stateDb, warned, ports, write } = setup(t);
  const mark = beforePython(ledger);
  write(round("r1", H1));
  const real = join(realpathSync(root), "ledger.jsonl");
  const sleep = t.mock.method(Atomics, "wait", () => "timed-out");
  underReviewsLock(real, boundedLock(5), () => {
    afterPython(
      ledger,
      mark,
      { repo: REPO, ref: REF, runId: "r1" },
      { ...ports, locks: boundedLock(0.2) },
    );
  });
  assertWaited(sleep.mock.calls, 200);
  assert.deepEqual([warned, store(stateDb).certs], [[NOTE("the reviews lock stayed busy")], []]);
});

void test("another PR's closed lineage in the repository leaves this PR's certification alone (l2-r1 F3)", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  const other = (row: Row): Row => ({ ...row, ref: "v0" });
  let mark = beforePython(ledger);
  write(other(round("p1", H1, findings)), other(capClose));
  afterPython(ledger, mark, { repo: REPO, ref: "v0" }, ports);
  mark = beforePython(ledger);
  write(round("r1", H2));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  assert.deepEqual([warned, store(stateDb).closed], [[], [["v0", H1, 0]]]);
  assert.deepEqual(store(stateDb).certs, pending(H2));
});

void test("the production reviews lock gives up after 5 s (l2-r1 F4)", (t) => {
  const { root, ledger, stateDb, warned, ports, write } = setup(t);
  const { locks, ...production } = ports;
  assert.ok(locks !== undefined);
  const mark = beforePython(ledger);
  write(round("r1", H1));
  const sleep = t.mock.method(Atomics, "wait", () => "timed-out");
  underReviewsLock(join(realpathSync(root), "ledger.jsonl"), boundedLock(30), () => {
    afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, production);
  });
  assertWaited(sleep.mock.calls, 5000);
  assert.deepEqual([warned, store(stateDb).certs], [[NOTE("the reviews lock stayed busy")], []]);
});

const TORN = '{"event":"complete",';
const MALFORMED = NOTE("a ledger line is malformed");

void test("a torn or malformed ledger line certifies nothing (l2-r2 F7)", (t) => {
  // The reviewer's repro: the mark, a clean round over the full range, then a torn line.
  const { ledger, stateDb, warned, ports, write } = setup(t);
  const mark = beforePython(ledger);
  write(round("a1", H1));
  writeFileSync(ledger, TORN, { flag: "a" });
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "a1" }, ports);
  assert.deepEqual([warned, store(stateDb).certs], [[MALFORMED], []]);
  // An older line that is not a JSON object stops it too, as it stops Python's validated reader.
  for (const line of ["not json", "[1]"]) {
    const old = setup(t);
    writeFileSync(old.ledger, `${line}\n`);
    const at = beforePython(old.ledger);
    old.write(round("r1", H1));
    afterPython(old.ledger, at, { repo: REPO, ref: REF, runId: "r1" }, old.ports);
    assert.deepEqual([old.warned, store(old.stateDb).certs], [[MALFORMED], []]);
  }
});

void test("a divergence close with a torn line after it neither closes nor seals (l2-r2 F7)", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  let mark = beforePython(ledger);
  write(round("r1", H1));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, ports);
  mark = beforePython(ledger);
  write(round("r2", H2, { ...findings, carb_decision: "redesign-required" }));
  writeFileSync(ledger, TORN, { flag: "a" });
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r2" }, ports);
  assert.deepEqual([warned, store(stateDb)], [[MALFORMED], { certs: pending(H1), closed: [] }]);
});

void test("the review options are read once, only when a round could certify, and never for a close (L3)", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  let reads = 0;
  const options = () => (reads++, OPTIONS);
  const counted = { ...ports, options };
  // An author's run and a round with an identity never certify, so they read no options.
  write({ event: "complete", role: "implementer", run_id: "a1" });
  let mark = beforePython(ledger);
  write(round("a1", H1, { ref: "v8" }));
  afterPython(ledger, mark, { repo: REPO, ref: "v8", runId: "a1" }, counted);
  mark = beforePython(ledger);
  write(round("i1", H1, { ref: "v7", implementer: "family-a:model", model: "family-b:model" }));
  afterPython(ledger, mark, { repo: REPO, ref: "v7", runId: "i1" }, counted);
  assert.equal(reads, 0);
  // The run's round and Python's amend of it read them once.
  mark = beforePython(ledger);
  write(round("r1", H1), round("r1", H1, { resolves_added: ["older"] }));
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, counted);
  assert.equal(reads, 1);
  mark = beforePython(ledger);
  write(capClose);
  afterPython(ledger, mark, { repo: REPO, ref: REF }, counted);
  const { certs, closed } = store(stateDb);
  assert.deepEqual([reads, warned, closed], [1, [], [[REF, H1, 0]]]);
  assert.ok(
    certs.length === FILES.length && certs.every(([, , v]) => String(v).startsWith(`${H1}~`)),
    JSON.stringify(certs),
  );
});

void test("without the options port, a round that could certify says so once and Python's close still closes (L3)", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  const production: BridgePorts = { lineage: ports.lineage };
  const mark = beforePython(ledger);
  write(round("r1", H1), round("r1", H1, { resolves_added: ["older"] }), capClose);
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, production);
  assert.deepEqual(
    [warned, store(stateDb)],
    [[UNJUDGED("the review options are not ported")], { certs: [], closed: [[REF, H1, 0]] }],
  );
});

void test("options that cannot be read say so once without their text, and the close still closes (L3)", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  const options = () => {
    throw new Error("/abs/path\n");
  };
  const other = (row: Row): Row => ({ ...row, repo: "other" });
  const mark = beforePython(ledger);
  // Another repository's round of the ref would hold it, but without options nothing is judged.
  write(other(round("o1", H2)), round("r1", H1), round("r1", H1, { resolves_added: ["x"] }));
  write(capClose);
  afterPython(ledger, mark, { repo: REPO, ref: REF, runId: "r1" }, { ...ports, options });
  assert.deepEqual(
    [warned, store(stateDb)],
    [[UNJUDGED("the review options cannot be read")], { certs: [], closed: [[REF, H1, 0]] }],
  );
});

void test("a float in Python's round leaves the lineage bridge deferred", (t) => {
  const { ledger, ports, warned, events } = setup(t);
  const json = JSON.stringify(round("float", H1));
  writeFileSync(ledger, json.slice(0, -1) + ',"elapsed_s":1.0}\n');
  afterPython(ledger, 0, { repo: REPO, ref: REF, runId: "float" }, ports);
  assert.deepEqual(warned, [NOTE("the ledger cannot be read")]);
  assert.deepEqual(events, ["lock ledger.jsonl.reviews.lock.sqlite", "unlock"]);
});
