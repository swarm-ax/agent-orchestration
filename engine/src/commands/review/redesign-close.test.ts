// L1 of the P1-2 design (#617, CRA #1329 P1-2): a round that closes its PR for a redesign records
// the PR's lineage over a real v4 store. It seals the newest round's head with a certification
// (Q2, option b), or closes at its own head when nothing was certified, so the redesign still
// starts one deeper. A second close of the ref at another head is skipped with a fixed note, a
// replay writes nothing, lineage turned off says nothing, and each failure names a fixed cause.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import type { LineageMetrics } from "../../review-pack/lineage-section.ts";
import {
  lineageAccess,
  listRecentPrLineage,
  openStateStore,
  recordCertifiedBlob,
  resolveLineageStart,
} from "../../state-store/entry.ts";
import { closeForRedesign, closingRow } from "./entry.ts";
import type { RedesignPorts, Row } from "./entry.ts";

const REPO = "github.com/o/r";
const REF = "PR-12";
const sha = (char: string) => char.repeat(40);
const [BASE, H1, H2, H3] = [sha("a"), sha("1"), sha("2"), sha("3")];
const FILES = ["lib/b.ts", "src/a.ts"];
// The closing records the effective LOC, as review-pack's start compares it with the parent's.
const METRICS: LineageMetrics = { prodFiles: FILES, allFiles: FILES, prodLoc: 5, effectiveLoc: 2 };
const NOT_RECORDED = (cause: string) =>
  `lineage: redesign close not recorded (${cause}); the round stands, and the redesign starts without this PR's lineage`;
const CLOSED =
  "lineage: redesign close skipped (the PR's lineage already closed at another head); the redesign builds on that closing";

const review = (run: string, head: string, extra: Row = {}): Row => ({
  event: "review-round",
  repo: REPO,
  ref: REF,
  run_id: run,
  base: BASE,
  head,
  dirty: false,
  result: "clean",
  ...extra,
});
const blocked = { result: "design-gap", finding_classes: { security: 1 } };
const closing = (head: string, extra: Row = {}) =>
  review("r9", head, { ...blocked, carb_decision: "redesign-required", ...extra });

function storeFile(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "redesign-close-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "state.sqlite");
  openStateStore(path, { nowMs: 1 }).close();
  return path;
}

function certify(path: string, head: string, files: readonly string[], prRef = REF) {
  const store = openStateStore(path, { nowMs: 1 });
  for (const file of files) {
    const blob = { repo: REPO, prRef, path: file, blobSha: sha("b"), depsFingerprint: "d" };
    recordCertifiedBlob(store, { ...blob, verifiedHeadSha: head, createdAtMs: 1 });
  }
  store.close();
}

/** The real store behind the writer; `calls` logs each port in order. */
function ports(path: string, overrides: Partial<RedesignPorts> = {}) {
  const calls: string[] = [];
  const real: RedesignPorts = {
    writer: () => {
      calls.push("open");
      const store = openStateStore(path, { nowMs: 1 });
      return { ok: true, store: { ...store, close: () => (calls.push("close"), store.close()) } };
    },
    metrics: (base, head) => (calls.push(`metrics ${base[0]}..${head[0]}`), METRICS),
    nowMs: () => 7,
  };
  return { calls, ports: { ...real, ...overrides } };
}

function state(path: string) {
  const store = openStateStore(path, { nowMs: 1 });
  try {
    const rows = listRecentPrLineage(store, REPO, 0).map((entry) => [
      entry.prRef,
      entry.closedHeadSha,
      entry.depth,
      entry.lineageId,
      entry.updatedAtMs,
      entry.prodLoc,
    ]);
    const sql = "SELECT path, verified_head_sha AS v FROM certified_blobs ORDER BY pr_ref, path";
    const certs = store.db
      .prepare(sql)
      .all()
      .map(({ path: file, v }) => [String(file), String(v)]);
    return { rows, certs };
  } finally {
    store.close();
  }
}

/** An incarnation key: `~` and 32 lowercase hex digits. */
const KEY = pythonRegex(String.raw`^~[0-9a-f]{32}\Z`);
const isKey = (key: unknown): boolean => typeof key === "string" && KEY.test(key);

const close = (rows: readonly Row[], given: RedesignPorts) =>
  closeForRedesign({ repo: REPO, prRef: REF, row: rows.at(-1) ?? {}, rows }, given);

void test("a round's cap or CARB redesign decision and a review-cap close are closing rows; nothing else is", () => {
  const yes: Row[] = [
    closing(H2),
    review("r3", H2, { ...blocked, cap_decision: "close-and-redesign" }),
    { event: "review-cap", repo: REPO, ref: REF, decision: "close-and-redesign" },
  ];
  const no: Row[] = [
    review("r1", H1),
    review("r3", H2, { cap_decision: "land" }),
    review("r3", H2, { carb_decision: "ok" }),
    { event: "review-cap", repo: REPO, ref: REF, decision: "final-review" },
    { event: "self-review", repo: REPO, ref: REF, carb_decision: "redesign-required" },
    { event: "review-cap", cap_decision: "close-and-redesign" },
  ];
  assert.deepEqual(yes.map(closingRow), [true, true, true]);
  assert.deepEqual(no.map(closingRow), [false, false, false, false, false, false]);
});

void test("the close seals the newest round's certified head, not the closing round's (Q2 b)", (t) => {
  const path = storeFile(t);
  certify(path, H1, FILES);
  const { calls, ports: given } = ports(path);
  const rows = [review("r1", H1), review("r2", H2, blocked), closing(H2)];
  assert.equal(close(rows, given), undefined);
  assert.deepEqual(calls, ["open", "metrics a..1", "close"]);
  const { rows: lineage, certs } = state(path);
  const [[prRef, head, depth, key, updated, loc] = []] = lineage;
  assert.deepEqual([lineage.length, prRef, head, depth, updated, loc], [1, REF, H1, 0, 7, 2]);
  assert.ok(isKey(key), String(key));
  assert.deepEqual(
    certs,
    FILES.map((file) => [file, `${H1}${String(key)}`]),
  );
});

void test("of two certified heads the newest round's is sealed and the older one's files are voided", (t) => {
  const path = storeFile(t);
  certify(path, H1, ["lib/b.ts"]);
  certify(path, H3, ["src/a.ts"]);
  const { calls, ports: given } = ports(path);
  const rows = [review("r1", H1), review("r2", H3), closing(H2)];
  assert.equal(close(rows, given), undefined);
  assert.deepEqual(calls, ["open", "metrics a..3", "close"]);
  const { rows: lineage, certs } = state(path);
  const [[, head, , key] = []] = lineage;
  assert.equal(head, H3);
  assert.deepEqual(certs, [
    ["lib/b.ts", `${H1}!`],
    ["src/a.ts", `${H3}${String(key)}`],
  ]);
});

void test("without a certification the close is at its own head and the redesign still starts one deeper", (t) => {
  const path = storeFile(t);
  // Another PR's certification at H1 is not this PR's.
  certify(path, H1, FILES, "PR-99");
  const { calls, ports: given } = ports(path);
  assert.equal(close([review("r1", H1, blocked), closing(H2)], given), undefined);
  assert.deepEqual(calls, ["open", "metrics a..2", "close"]);
  assert.deepEqual(
    state(path).rows.map(([prRef, head, depth]) => [prRef, head, depth]),
    [[REF, H2, 0]],
  );
  const store = openStateStore(path, { nowMs: 1 });
  try {
    const input = { repo: REPO, prRef: "PR-13", prodFiles: FILES, prodLoc: 2, linkedIssues: [] };
    const start = resolveLineageStart(lineageAccess(store, {}), input);
    assert.deepEqual([start.status, start.depth], ["lineage", 1]);
  } finally {
    store.close();
  }
});

void test("a replay of the close writes nothing and says nothing (Q1)", (t) => {
  const path = storeFile(t);
  certify(path, H1, FILES);
  const rows = [review("r1", H1), closing(H2)];
  assert.equal(close(rows, ports(path).ports), undefined);
  const before = state(path);
  // The sealed certification still names H1, so the replay chooses H1 again.
  const { calls, ports: later } = ports(path, { nowMs: () => 9 });
  assert.equal(close(rows, later), undefined);
  assert.deepEqual(calls, ["open", "metrics a..1", "close"]);
  assert.deepEqual(state(path), before);
  // Without a certification the replay is at the closing row's head again.
  const bare = storeFile(t);
  assert.equal(close([closing(H2)], ports(bare).ports), undefined);
  const first = state(bare);
  assert.equal(close([closing(H2)], ports(bare, { nowMs: () => 9 }).ports), undefined);
  assert.deepEqual(state(bare), first);
});

void test("a second close of the ref at another head is skipped with a fixed note and keeps the key (Q1)", (t) => {
  const path = storeFile(t);
  certify(path, H1, FILES);
  assert.equal(close([review("r1", H1), closing(H2)], ports(path).ports), undefined);
  const before = state(path);
  // The PR goes on after its redesign close: a clean round certifies H3, and a later round closes.
  certify(path, H3, ["src/a.ts"]);
  const pending = state(path);
  const rows = [review("r1", H1), closing(H2), review("r4", H3), closing(H3)];
  const { calls, ports: given } = ports(path, { nowMs: () => 9 });
  assert.equal(close(rows, given), CLOSED);
  assert.deepEqual(calls, ["open", "metrics a..3", "close"]);
  assert.deepEqual(state(path).rows, before.rows);
  // Nothing is sealed or voided: H3's certification stays pending.
  assert.deepEqual(state(path).certs, pending.certs);
  assert.ok(pending.certs.some(([file, v]) => file === "src/a.ts" && v === `${H3}?`));
});

void test("lineage turned off says nothing; a refused or failing store names a fixed cause", (t) => {
  const path = storeFile(t);
  const rows = [closing(H2)];
  for (const reason of ["daemon-disabled", "python-engine", "no-state-store"]) {
    const writer = () => ({ ok: false as const, reason, detail: "/abs/path\n" });
    assert.equal(close(rows, { ...ports(path).ports, writer }), undefined, reason);
  }
  const refused = [
    ["state-store-outdated", "the state store predates the lineage tables"],
    ["state-store-unsupported", "the state store has a newer or unknown schema"],
    ["state-store-unavailable", "the state store cannot be opened"],
    ["state-store-error", "the state store failed"],
  ];
  for (const [reason = "", cause = ""] of refused) {
    const writer = () => ({ ok: false as const, reason, detail: "/abs/path\n" });
    assert.equal(close(rows, { ...ports(path).ports, writer }), NOT_RECORDED(cause), reason);
  }
  // A thrown value whose text throws in turn is still named by its stage.
  const hostile = Object.defineProperty(new Error(), "message", {
    get: () => {
      throw new Error("MARKER");
    },
  });
  const failing: [string, Partial<RedesignPorts>][] = [
    [
      "the state store cannot be opened",
      {
        writer: () => {
          throw hostile;
        },
      },
    ],
    [
      "the git range failed",
      {
        metrics: () => {
          throw hostile;
        },
      },
    ],
    ["a changed path is not UTF-8", { metrics: () => undefined }],
    [
      "the clock failed",
      {
        nowMs: () => {
          throw hostile;
        },
      },
    ],
  ];
  for (const [cause, overrides] of failing) {
    const { calls, ports: given } = ports(path, overrides);
    assert.equal(close(rows, given), NOT_RECORDED(cause), cause);
    assert.equal(calls.filter((call) => call === "open").length, calls.includes("close") ? 1 : 0);
  }
  assert.deepEqual(state(path).rows, []);
});

void test("a closing without a range, or with a short head, is not recorded and says why", (t) => {
  const path = storeFile(t);
  const cases: Row[][] = [
    [closing(H2, { head: undefined })],
    [closing(H2, { base: "" })],
    [closing(H2, { head: "abc1234" })],
    [{ event: "review-cap", repo: REPO, ref: REF, decision: "close-and-redesign" }],
  ];
  for (const rows of cases) {
    const { calls, ports: given } = ports(path);
    assert.equal(
      close(rows, given),
      NOT_RECORDED("the closing has no range"),
      JSON.stringify(rows),
    );
    assert.deepEqual(calls, ["open", "close"]);
  }
  assert.deepEqual(state(path).rows, []);
});

void test("a store write that fails names a fixed cause, and a locked store says so", (t) => {
  const path = storeFile(t);
  const base = ports(path).ports;
  const lockedError = Object.assign(new Error("database is locked /abs/path"), { errcode: 5 });
  const writer = (thrown: unknown) => () => {
    const opened = base.writer();
    if (!opened.ok) return opened;
    const tx = () => {
      throw thrown;
    };
    return { ok: true as const, store: { ...opened.store, tx } };
  };
  const rows = [closing(H2)];
  const plain = { ...base, writer: writer(new Error("boom /abs/path\n")) };
  assert.equal(close(rows, plain), NOT_RECORDED("the state store write failed"));
  const locked = { ...base, writer: writer(lockedError) };
  assert.equal(close(rows, locked), NOT_RECORDED("the state store is locked"));
  assert.deepEqual(state(path).rows, []);
});

void test("only a review round's head is the closed head: a self-review certifies nothing", (t) => {
  const path = storeFile(t);
  certify(path, H1, ["lib/b.ts"]);
  certify(path, H3, ["src/a.ts"]);
  const { calls, ports: given } = ports(path);
  const self = { event: "self-review", repo: REPO, ref: REF, base: BASE, head: H3, dirty: false };
  assert.equal(close([review("r1", H1), self, closing(H2)], given), undefined);
  assert.deepEqual(calls, ["open", "metrics a..1", "close"]);
  assert.equal(state(path).rows[0]?.[1], H1);
});

void test("a store read that fails names a fixed cause, and a locked store says so", (t) => {
  const path = storeFile(t);
  const base = ports(path).ports;
  const writer = (thrown: unknown) => () => {
    const opened = base.writer();
    if (!opened.ok) return opened;
    const read = () => {
      throw thrown;
    };
    return { ok: true as const, store: { ...opened.store, read } };
  };
  const rows = [closing(H2)];
  const plain = { ...base, writer: writer(new Error("boom /abs/path\n")) };
  assert.equal(close(rows, plain), NOT_RECORDED("the state store read failed"));
  const busy = Object.assign(new Error("database is busy /abs/path"), { errcode: 5 });
  assert.equal(
    close(rows, { ...base, writer: writer(busy) }),
    NOT_RECORDED("the state store is locked"),
  );
  assert.deepEqual(state(path).rows, []);
});

void test("a review-cap close has no range: without a certification it closes at the newest round's (L2)", (t) => {
  const path = storeFile(t);
  const cap = { event: "review-cap", repo: REPO, ref: REF, decision: "close-and-redesign" };
  const { calls, ports: given } = ports(path);
  const rows = [review("r1", H1, blocked), review("r2", H3, blocked), cap];
  assert.equal(close(rows, given), undefined);
  assert.deepEqual(calls, ["open", "metrics a..3", "close"]);
  assert.equal(state(path).rows[0]?.[1], H3);
});
