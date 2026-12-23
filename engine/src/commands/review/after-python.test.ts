// L2 of the P1-2/P2-1 design (#617, CRA #1329 P2-1): the lineage of the rows Python appended,
// over a hand-written ledger and a real v4 store. The mark is the ledger's next line position, so a
// rotation keeps it. Only the invocation's ref and run are bridged, a recorded run never certifies
// again, the ref's earlier rows judge the round, a closing review-cap row closes the PR, the ledger
// is read under the reviews lock and released before any store write, and each failure is one note.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";

import { listRecentPrLineage, openStateStore } from "../../state-store/entry.ts";
import { afterPython, beforePython } from "./after-python.ts";
import type { BridgePorts } from "./after-python.ts";
import type { RoundLineage, Row } from "./entry.ts";

const REPO = "r";
const REF = "v1";
const sha = (char: string) => char.repeat(40);
const [BASE, H1, H2] = [sha("a"), sha("1"), sha("2")];
const FILES = ["lib/b.ts", "src/a.ts"];
const OPTIONS = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: [] };
const NOTE = (cause: string) =>
  `lineage: rounds not bridged (${cause}); Python's round stands without cross-PR lineage`;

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
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, ports);
  assert.deepEqual(warned, []);
  assert.deepEqual(events, ["lock ledger.jsonl.reviews.lock.sqlite", "unlock", "open"]);
  assert.deepEqual(store(stateDb).certs, pending(H1));
});

void test("only the invocation's ref and run are bridged; without --run-id every run of the ref is", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  const mark = beforePython(ledger);
  write(round("other", H1), round("r1", H1, { ref: "v9" }));
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, ports);
  assert.deepEqual([warned, store(stateDb).certs], [[], []]);
  afterPython(ledger, mark, { ref: REF }, ports);
  assert.deepEqual([warned, store(stateDb).certs], [[], pending(H1)]);
});

void test("a recorded run's amend, a findings round and an earlier round's open findings certify nothing", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  write(round("r1", H1));
  let mark = beforePython(ledger);
  write(round("r1", H1, { resolves_added: ["older"] }));
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, ports);
  mark = beforePython(ledger);
  write(round("r2", H2, findings));
  afterPython(ledger, mark, { ref: REF, runId: "r2" }, ports);
  // r3 is clean, but r2's security finding stays open: nothing resolves it.
  mark = beforePython(ledger);
  write(round("r3", H2));
  afterPython(ledger, mark, { ref: REF, runId: "r3" }, ports);
  assert.deepEqual([warned, store(stateDb).certs], [[], []]);
});

void test("a closing review-cap row closes the PR at its certified head, else at its newest round's", (t) => {
  const { ledger, stateDb, warned, ports, write } = setup(t);
  let mark = beforePython(ledger);
  write(round("r1", H1));
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, ports);
  mark = beforePython(ledger);
  write(round("r2", H2, findings), round("r3", H2, findings), capClose);
  afterPython(ledger, mark, { ref: REF }, ports);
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
  afterPython(bare.ledger, start, { ref: REF }, bare.ports);
  assert.deepEqual([bare.warned, store(bare.stateDb).closed], [[], [[REF, H2, 0]]]);
});

void test("a ledger rotated after the mark keeps its positions, so the appended row is still found", (t) => {
  const { root, ledger, stateDb, ports, write } = setup(t);
  write(round("r0", H1, { ref: "v9" }), round("r0", H1, { ref: "v8" }));
  const mark = beforePython(ledger);
  renameSync(ledger, join(root, "ledger.jsonl.archive-0000000000000001"));
  write(round("r1", H1));
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, ports);
  assert.deepEqual(store(stateDb).certs, pending(H1));
});

void test("lineage off reads nothing; each failure prints one fixed note and writes nothing", (t) => {
  const { root, ledger, stateDb, events, warned, ports, write } = setup(t);
  const mark = beforePython(ledger);
  write(round("r1", H1));
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, { ...ports, lineage: undefined });
  assert.deepEqual([events, warned], [[], []]);
  afterPython(ledger, undefined, { ref: REF, runId: "r1" }, ports);
  const options = () => {
    throw new Error("/abs/path\n");
  };
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, { ...ports, options });
  // A row of the ref that is not canonical stops the bridge, as it would stop Python's reader.
  const odd = setup(t);
  const at = beforePython(odd.ledger);
  odd.write(round("r1", H1, { finding_classes: { security: 1.5 } }));
  afterPython(odd.ledger, at, { ref: REF, runId: "r1" }, odd.ports);
  writeFileSync(join(root, "ledger.jsonl.order"), "");
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, ports);
  assert.deepEqual(warned, [
    NOTE("the ledger could not be read before Python"),
    NOTE("the review options cannot be read"),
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
  afterPython(ledger, mark, { ref: REF, runId: "r1" }, { ...ports, locks });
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
    afterPython(ledger, mark, { ref: REF, runId: "r1" }, ports);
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
  afterPython(ledger, mark, { ref: REF }, { ...ports, lineage: failing });
  assert.deepEqual(
    warned.map((line) => line.split(" (")[0]),
    ["certified blobs not recorded", "lineage: redesign close not recorded"],
  );
  assert.deepEqual(store(stateDb).closed, []);
  // A null `_cap_round` stops judging that round only: the review-cap close after it still closes.
  const odd = setup(t);
  mark = beforePython(odd.ledger);
  odd.write(round("r1", H1, { _cap_round: null }), capClose);
  afterPython(odd.ledger, mark, { ref: REF }, odd.ports);
  assert.deepEqual(odd.warned, [NOTE("a round's outcome cannot be judged")]);
  assert.deepEqual(store(odd.stateDb).closed, [[REF, H1, 0]]);
});
