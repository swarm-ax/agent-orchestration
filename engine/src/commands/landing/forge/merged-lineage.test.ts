// The merged PR's lineage (cases.md D5): land-check records it through `recordInferredLineage`
// under the keys of the review round it accepted at the merged head. Recording is best-effort
// (CRA #1329 P1-1): any failure is a note and the merge stands; a replay of the head writes nothing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { openStateStore, SchemaVersionError } from "../../../state-store/entry.ts";
import type { StateStore } from "../../../state-store/entry.ts";
import type { LineageWriter } from "../../review/entry.ts";
import type { MergedClosing } from "../ports.ts";
import { closingKeys, mergedLineage } from "./entry.ts";
import type { MergedLineagePorts } from "./entry.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const CLOSING: MergedClosing = {
  repo: "r",
  prRef: "https:-github.com-o-r-pull-12",
  base: "c".repeat(40),
  head: HEAD,
  linkedIssues: ["github.com/o/r#5"],
};
const METRICS = { prodFiles: ["src/a.ts"], allFiles: ["docs/x.md", "src/a.ts"], prodLoc: 3 };
const TAIL = "the merge stands; a follow-up PR starts without this lineage";

function storePath(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "merged-lineage-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "state.sqlite");
}

const rows = (path: string) => {
  const store = openStateStore(path, { nowMs: 1 });
  try {
    return store.db.prepare("SELECT * FROM pr_lineage ORDER BY repo, pr_ref").all();
  } finally {
    store.close();
  }
};

/** Ports over a real store at `path`, counting opens and closes. */
function ports(path: string, overrides: Partial<MergedLineagePorts> = {}, nowMs = 5) {
  const seen = { opened: 0, closed: 0, metrics: [] as string[][] };
  const writer = (): LineageWriter => {
    seen.opened += 1;
    const store = openStateStore(path, { nowMs: 1 });
    const close = () => {
      seen.closed += 1;
      store.close();
    };
    return { ok: true, store: { ...store, close } };
  };
  const metrics = (base: string, head: string) => {
    seen.metrics.push([base, head]);
    return { ...METRICS, effectiveLoc: 3 };
  };
  return { seen, ports: { writer, metrics, nowMs: () => nowMs, ...overrides } };
}

void test("a merged closing records the PR's lineage once, with review-pack's range metrics", (t) => {
  const path = storePath(t);
  const first = ports(path);
  assert.equal(mergedLineage(first.ports).record(CLOSING), undefined);
  assert.deepEqual(first.seen, { opened: 1, closed: 1, metrics: [[CLOSING.base, HEAD]] });
  const [row, ...rest] = rows(path);
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [row?.repo, row?.pr_ref, row?.closed_head_sha, row?.prod_files_json, row?.prod_loc],
    ["r", CLOSING.prRef, HEAD, '["src/a.ts"]', 3],
  );
  assert.deepEqual([row?.linked_issues_json, row?.created_at_ms], ['["github.com/o/r#5"]', 5]);
  // The same repo, PR and head again writes nothing, even at a later time.
  const again = ports(path, {}, 9);
  assert.equal(mergedLineage(again.ports).record(CLOSING), undefined);
  assert.deepEqual(rows(path), [row]);
  assert.equal(again.seen.closed, 1);
});

void test("the closing records review-pack's effective LOC and files when no file is production", (t) => {
  const path = storePath(t);
  const docs = { prodFiles: [], allFiles: ["docs/x.md"], prodLoc: 0, effectiveLoc: 4 };
  const { ports: given } = ports(path, { metrics: () => docs });
  assert.equal(mergedLineage(given).record({ ...CLOSING, prRef: "12" }), undefined);
  const [row] = rows(path);
  assert.deepEqual([row?.prod_files_json, row?.prod_loc], ['["docs/x.md"]', 4]);
});

const NOTE = (cause: string) => `note: PR lineage not recorded (${cause}); ${TAIL}`;
const raise = (value: unknown) => (): never => {
  throw value;
};
const sqliteError = (errcode: number) =>
  Object.assign(new Error("/abs/state.sqlite\n"), { errcode });
/** A store whose transaction throws `value` (the write stage). */
const failingTx = (path: string, value: unknown) => (): LineageWriter => {
  const store = openStateStore(path, { nowMs: 1 });
  return { ok: true, store: { ...store, tx: raise(value) } };
};

void test("a refused, broken or failing store is a note naming a fixed cause, never a throw", (t) => {
  const path = storePath(t);
  const refused = (reason: string): LineageWriter => ({
    ok: false,
    reason,
    detail: "/abs\n\u001b",
  });
  const cases: [Partial<MergedLineagePorts>, string][] = [
    [{ writer: () => refused("daemon-disabled") }, "AO_NO_DAEMON=1 turns lineage off"],
    [{ writer: () => refused("python-engine") }, "AO_ENGINE=python turns lineage off"],
    [{ writer: () => refused("no-state-store") }, "no state store is configured"],
    [
      { writer: () => refused("state-store-outdated") },
      "the state store predates the lineage tables",
    ],
    [
      { writer: () => refused("state-store-unsupported") },
      "the state store has a newer or unknown schema",
    ],
    [{ writer: () => refused("state-store-unavailable") }, "the state store cannot be opened"],
    [{ writer: () => refused("state-store-error") }, "the state store failed"],
    [{ writer: () => refused("x\n/abs\u001b") }, "lineage is off"],
    [{ writer: () => refused("constructor") }, "lineage is off"],
    [{ writer: () => assert.fail("unreadable /abs/store") }, "the state store cannot be opened"],
    [
      { writer: raise(new SchemaVersionError(5, 4)) },
      "the state store has a newer or unknown schema",
    ],
    [{ writer: raise(sqliteError(5)) }, "the state store is locked"],
    [{ writer: raise(sqliteError(6)) }, "the state store is locked"],
    [{ writer: raise(sqliteError(517)) }, "the state store is locked"],
    [{ writer: raise(sqliteError(14)) }, "the state store cannot be opened"],
    [{ metrics: () => undefined }, "a changed path is not UTF-8"],
    [{ metrics: () => assert.fail("git failed: /abs\nx") }, "the git range failed"],
    [{ metrics: raise(sqliteError(5)) }, "the git range failed"],
    [{ metrics: raise(new SchemaVersionError(5, 4)) }, "the git range failed"],
    [{ nowMs: () => assert.fail("no clock") }, "the clock failed"],
    [{ nowMs: raise(sqliteError(5)) }, "the clock failed"],
    [{ writer: failingTx(path, new Error("disk full: /abs")) }, "the state store write failed"],
    [{ writer: failingTx(path, sqliteError(5)) }, "the state store is locked"],
    [{ writer: failingTx(path, sqliteError(13)) }, "the state store write failed"],
    [
      { writer: failingTx(path, new SchemaVersionError(5, 4)) },
      "the state store has a newer or unknown schema",
    ],
  ];
  for (const [overrides, cause] of cases) {
    const run = ports(path, overrides);
    assert.equal(mergedLineage(run.ports).record(CLOSING), NOTE(cause));
    assert.equal(run.seen.closed, run.seen.opened, cause);
  }
  assert.deepEqual(rows(path), []);
});

void test("a merged head that is not a full object id is a note before the store opens", (t) => {
  const path = storePath(t);
  for (const head of ["abc", "A".repeat(40), `${HEAD}\n`, "a".repeat(41)]) {
    const run = ports(path);
    const note = mergedLineage(run.ports).record({ ...CLOSING, head });
    assert.equal(note, NOTE("the merged head is not a full object id"), head);
    assert.deepEqual([run.seen.opened, run.seen.metrics], [0, []], head);
  }
  const sha256 = ports(path);
  assert.equal(mergedLineage(sha256.ports).record({ ...CLOSING, head: "e".repeat(64) }), undefined);
  assert.equal(rows(path).length, 1);
});

// A thrown value that is not an Error, or one whose every trap throws, still names its stage.
const boom = () => {
  throw new Error("/abs/trap\n");
};
const HOSTILE: readonly unknown[] = [
  Object.create(null),
  { toString: "oops" },
  { toString: boom, message: "/abs\n" },
  new Proxy({}, { get: boom, has: boom, getPrototypeOf: boom, ownKeys: boom }),
  Symbol("/abs\n"),
  "/abs\n\u001b[31m",
  undefined,
];

void test("a hostile thrown value is the stage's fixed note, never a throw (#1604 R2)", (t) => {
  const path = storePath(t);
  for (const [index, value] of HOSTILE.entries()) {
    const stages: [Partial<MergedLineagePorts>, string][] = [
      [{ writer: raise(value) }, "the state store cannot be opened"],
      [{ metrics: raise(value) }, "the git range failed"],
      [{ nowMs: raise(value) }, "the clock failed"],
      [{ writer: failingTx(path, value) }, "the state store write failed"],
    ];
    for (const [overrides, cause] of stages) {
      const run = ports(path, overrides);
      assert.equal(mergedLineage(run.ports).record(CLOSING), NOTE(cause), `${index}: ${cause}`);
    }
  }
  const trapped = new Proxy({ ok: true }, { get: boom });
  const run = ports(path, { writer: () => trapped as unknown as LineageWriter });
  assert.equal(mergedLineage(run.ports).record(CLOSING), NOTE("the state store cannot be opened"));
  assert.deepEqual(rows(path), []);
});

void test("a closing whose fields throw is a fixed note before the store opens (#1604 R4)", (t) => {
  const path = storePath(t);
  for (const hostile of [
    new Proxy({ ...CLOSING }, { get: boom }),
    {
      ...CLOSING,
      get head(): string {
        return boom();
      },
    },
  ]) {
    const run = ports(path);
    const note = mergedLineage(run.ports).record(hostile as MergedClosing);
    assert.equal(note, NOTE("the merged closing cannot be read"));
    assert.deepEqual([run.seen.opened, run.seen.metrics], [0, []]);
  }
  assert.deepEqual(rows(path), []);
});

void test("a store that fails to close after the write keeps the recorded lineage", (t) => {
  const path = storePath(t);
  const writer = (): LineageWriter => {
    const store: StateStore = openStateStore(path, { nowMs: 1 });
    const close = () => {
      store.close();
      throw new Error("close failed");
    };
    return { ok: true, store: { ...store, close } };
  };
  const { ports: given } = ports(path, { writer });
  assert.equal(mergedLineage(given).record(CLOSING), undefined);
  assert.equal(rows(path).length, 1);
});

const round = (ref: unknown, head = HEAD, event = "review-round", repo: unknown = "r") => ({
  event,
  repo,
  ref,
  head,
});

void test("closingKeys takes the newest accepted review round at the merged head", () => {
  const accepted = [
    round("12"),
    round("https:-github.com-o-r-pull-12"),
    round("PR-12", HEAD, "review-cap"),
    round("github.com/o/r#12", OTHER),
    round(7),
    round(""),
    round("x", HEAD, "review-round", ""),
    round("y", HEAD, "review-round", 3),
  ];
  assert.deepEqual(closingKeys(accepted, HEAD), {
    repo: "r",
    prRef: "https:-github.com-o-r-pull-12",
  });
  assert.deepEqual(closingKeys(accepted, OTHER), { repo: "r", prRef: "github.com/o/r#12" });
  assert.equal(closingKeys(accepted, "d".repeat(40)), undefined);
  assert.equal(closingKeys([], HEAD), undefined);
});
