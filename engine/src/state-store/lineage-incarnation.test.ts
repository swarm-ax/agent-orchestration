// Incarnation case table rows I1-I19 (see the #1460 description).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  collapseCertifiedBlobs,
  lineageAccess,
  listRecentPrLineage,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  recordPrLineage,
  resolveLineageStart,
  type LineageAccess,
  type LineageStart,
  type StateStore,
} from "./entry.ts";

const REPO = "owner/repo";
const OTHER_REPO = "other/repo";
const KEY_RE = pythonRegex("^~[0-9a-f]{32}\\Z");
const work = (dir: string): string[] => [`${dir}/1.ts`, `${dir}/2.ts`, `${dir}/3.ts`];
const [A, B, C, D] = ["a", "b", "c", "d"].map(work) as [string[], string[], string[], string[]];
const head = (n: number): string => n.toString(16).padStart(40, "0");
const BLOB = "a".repeat(40);
const FP = "d".repeat(64);

function openTemp(t: TestContext): StateStore {
  const root = mkdtempSync(join(tmpdir(), "lineage-incarnation-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

type Close = { files?: string[]; nowMs?: number; prodLoc?: number; repo?: string };

function close(store: StateStore, prRef: string, closedHeadSha: string, options: Close = {}) {
  return recordInferredLineage(store, {
    repo: options.repo ?? REPO,
    prRef,
    prodFiles: options.files ?? A,
    prodLoc: options.prodLoc ?? 100,
    linkedIssues: [],
    closedHeadSha,
    nowMs: options.nowMs ?? 100,
  });
}

function certify(
  store: StateStore,
  prRef: string,
  path: string,
  verifiedHeadSha: string,
  repo = REPO,
) {
  recordCertifiedBlob(store, {
    repo,
    prRef,
    path,
    blobSha: BLOB,
    depsFingerprint: FP,
    verifiedHeadSha,
    createdAtMs: 500,
  });
}

const begin = (access: LineageAccess, prRef: string, files = A): LineageStart =>
  resolveLineageStart(access, {
    repo: REPO,
    prRef,
    prodFiles: files,
    prodLoc: 100,
    linkedIssues: [],
  });

function carried(access: LineageAccess, prRef: string, start: LineageStart, paths: string[]) {
  return collapseCertifiedBlobs(access, {
    repo: REPO,
    prRef,
    start,
    paths,
    observed: paths.map((path) => ({ path, blobSha: BLOB, depsFingerprint: FP })),
  }).certified;
}

const keyOf = (start: LineageStart): string => (start.status === "lineage" ? start.lineageId : "");
const rowCount = (store: StateStore): unknown =>
  store.db.prepare("SELECT COUNT(*) AS n FROM pr_lineage").get()?.n;

void test("I1-I3: a root gets a random key, and replaying a closing is a no-op", (t) => {
  const store = openTemp(t);
  const root = close(store, "pr:10", head(1));
  assert.equal(KEY_RE.test(root.entry.lineageId), true);
  assert.deepEqual([root.entry.depth, root.inference?.parent], [0, undefined]);

  const child = close(store, "pr:11", head(2), { nowMs: 200 });
  assert.deepEqual([child.entry.lineageId, child.entry.depth], [root.entry.lineageId, 1]);
  for (const nowMs of [300, 400]) {
    const again = close(store, "pr:10", head(1), { nowMs });
    assert.deepEqual([again.entry, again.inference], [root.entry, undefined]);
    const childAgain = close(store, "pr:11", head(2), { nowMs, files: B });
    assert.deepEqual([childAgain.entry, childAgain.inference], [child.entry, undefined]);
  }
  const rows = listRecentPrLineage(store, REPO, 0).map((row) => [row.prRef, row.depth]);
  assert.deepEqual(rows, [
    ["pr:11", 1],
    ["pr:10", 0],
  ]);
  assert.equal(begin(lineageAccess(store, {}), "pr:12").depth, 2);
});

void test("I4-I5: a re-close follows only PRs first recorded before it", (t) => {
  const store = openTemp(t);
  const root = close(store, "pr:10", head(1)).entry;
  close(store, "pr:11", head(2));
  // pr:10 closes again at a new head with the same work: pr:11 descends from it.
  const reclosed = close(store, "pr:10", head(3), { nowMs: 300 });
  const { lineageId } = reclosed.entry;
  assert.deepEqual([reclosed.entry.depth, reclosed.entry.epoch], [0, 0]);
  assert.deepEqual(reclosed.inference, {
    lineageId,
    depth: 0,
    epoch: 0,
    similarity: 0,
    sharedIssues: [],
    resetBySimplification: false,
  });
  assert.equal(KEY_RE.test(lineageId), true);
  assert.notEqual(lineageId, root.lineageId);

  // A reopened follow-up keeps its place behind the older PR.
  const store2 = openTemp(t);
  const first = close(store2, "pr:10", head(1)).entry;
  close(store2, "pr:11", head(2));
  const follow = close(store2, "pr:11", head(4), { nowMs: 300 });
  assert.deepEqual(
    [follow.entry.depth, follow.entry.lineageId, follow.inference?.parent?.prRef],
    [1, first.lineageId, "pr:10"],
  );
});

void test("I6-I7: three incarnations of one number never share certifications", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", head(1));
  const first = close(store, "pr:11", head(11)).entry;
  certify(store, "pr:11", "a/1.ts", head(11));
  const second = close(store, "pr:10", head(3), { files: B }).entry;
  assert.notEqual(second.lineageId, first.lineageId);
  close(store, "pr:12", head(12), { files: B });
  certify(store, "pr:12", "b/1.ts", head(12));
  assert.deepEqual(carried(ok, "pr:19", begin(ok, "pr:19", B), ["b/1.ts"]), ["b/1.ts"]);

  // The third close at the same head H3 is a replay of the second: nothing new is recorded.
  const third = close(store, "pr:10", head(3), { files: C, nowMs: 900 });
  assert.deepEqual([third.entry, third.inference], [second, undefined]);
  const followC = begin(ok, "pr:13", C);
  assert.equal(followC.status === "lineage" ? followC.parent : "none", undefined);
  assert.deepEqual(carried(ok, "pr:13", followC, ["a/1.ts", "b/1.ts"]), []);

  // At a new head the third incarnation gets its own key.
  const fresh = close(store, "pr:10", head(5), { files: C }).entry;
  const keys = new Set([first.lineageId, second.lineageId, fresh.lineageId]);
  assert.equal(keys.size, 3);
  const followFresh = begin(ok, "pr:14", C);
  assert.equal(keyOf(followFresh), fresh.lineageId);
  assert.deepEqual(carried(ok, "pr:14", followFresh, ["a/1.ts", "b/1.ts"]), []);
});

void test("I8: a PR named like a derived id cannot join another incarnation", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const literal = close(store, `pr:10@${head(3)}`, head(30), { files: C }).entry;
  close(store, "pr:15", head(15), { files: C });
  certify(store, "pr:15", "c/1.ts", head(15));
  close(store, "pr:10", head(1));
  close(store, "pr:11", head(11));
  const reused = close(store, "pr:10", head(3), { files: B }).entry;
  assert.notEqual(reused.lineageId, literal.lineageId);
  const followB = begin(ok, "pr:12", B);
  assert.equal(keyOf(followB), reused.lineageId);
  assert.deepEqual(carried(ok, "pr:12", followB, ["c/1.ts"]), []);
  assert.deepEqual(carried(ok, "pr:16", begin(ok, "pr:16", C), ["c/1.ts"]), ["c/1.ts"]);
});

void test("I9: four incarnations of one number each carry only their own certification", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const works = [A, B, C, D];
  const keys = works.map((files, k) => {
    close(store, "pr:10", head(k + 1), { files });
    const follower = close(store, `pr:2${k}`, head(20 + k), { files }).entry;
    certify(store, `pr:2${k}`, `w${k}/x.ts`, head(20 + k));
    return follower.lineageId;
  });
  assert.equal(new Set(keys).size, 4);
  const paths = works.map((_, k) => `w${k}/x.ts`);
  for (const [k, files] of works.entries()) {
    const last = begin(ok, `pr:3${k}`, files);
    assert.equal(keyOf(last), keys[k]);
    assert.deepEqual(carried(ok, `pr:3${k}`, last, paths), [`w${k}/x.ts`]);
  }
});

void test("I10-I11: a start resolved before a root was reused stops admitting donors", (t) => {
  for (const files of [B, A]) {
    const store = openTemp(t);
    const ok = lineageAccess(store, {});
    close(store, "pr:10", head(1));
    const old = begin(ok, "pr:20");
    certify(store, "pr:10", "a/2.ts", head(1));
    assert.deepEqual(carried(ok, "pr:20", old, ["a/2.ts"]), ["a/2.ts"]);
    const reused = close(store, "pr:10", head(2), { files }).entry;
    assert.notEqual(reused.lineageId, keyOf(old));
    certify(store, "pr:10", "a/1.ts", head(2));
    assert.deepEqual(carried(ok, "pr:20", old, ["a/1.ts", "a/2.ts"]), []);
  }
});

void test("I12-I13: an allocated key already stored in any repo aborts the close", (t) => {
  for (const repo of [REPO, OTHER_REPO]) {
    const store = openTemp(t);
    const taken = close(store, "pr:10", head(1), { repo }).entry.lineageId;
    const bytes = Buffer.from(taken.slice(1), "hex");
    const draw = t.mock.method(crypto, "randomBytes", () => bytes);
    assert.throws(() => close(store, "pr:50", head(5), { files: D }), {
      message: "lineage key collision; retry recordInferredLineage",
    });
    draw.mock.restore();
    assert.equal(rowCount(store), 1);
    assert.equal(KEY_RE.test(close(store, "pr:50", head(5), { files: D }).entry.lineageId), true);
  }
});

void test("I14-I15: only an allocated key with a parent admits other PRs' certifications", (t) => {
  const hex = "0123456789abcdef".repeat(2);
  const cases: [string, boolean][] = [
    [`~${hex}`, true],
    [`${REPO}#pr:60`, false],
    [`x~${hex}`, false],
    [`~${hex}x`, false],
    [`~${hex.slice(1)}`, false],
    [`~${hex.toUpperCase()}`, false],
  ];
  for (const [lineageId, admitted] of cases) {
    const store = openTemp(t);
    const ok = lineageAccess(store, {});
    recordPrLineage(store, {
      repo: REPO,
      prRef: "pr:60",
      lineageId,
      depth: 0,
      closedHeadSha: head(6),
      prodFiles: D,
      prodLoc: 100,
      linkedIssues: [],
      nowMs: 100,
    });
    certify(store, "pr:60", "d/1.ts", head(6));
    const live = begin(ok, "pr:61", D);
    assert.equal(keyOf(live), lineageId);
    assert.deepEqual(
      [lineageId, carried(ok, "pr:61", live, ["d/1.ts"]).length],
      [lineageId, admitted ? 1 : 0],
    );
    if (live.status !== "lineage" || !admitted) continue;
    const { parent, ...bare } = live;
    assert.equal(parent?.prRef, "pr:60");
    assert.deepEqual(carried(ok, "pr:61", bare, ["d/1.ts"]), []);
  }
});

void test("I16: a simplification reset keeps the incarnation key", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const root = close(store, "pr:10", head(1)).entry;
  const reset = close(store, "pr:11", head(11), { prodLoc: 60 });
  assert.equal(reset.inference?.resetBySimplification, true);
  assert.deepEqual(
    [reset.entry.depth, reset.entry.epoch, reset.entry.lineageId],
    [0, 1, root.lineageId],
  );
  certify(store, "pr:11", "a/1.ts", head(11));
  const next = begin(ok, "pr:12");
  assert.equal(keyOf(next), root.lineageId);
  assert.deepEqual(carried(ok, "pr:12", next, ["a/1.ts"]), ["a/1.ts"]);
});

type Fixture = {
  readonly row: string;
  readonly setup: (store: StateStore) => void;
  readonly prRef: string;
  readonly files: string[];
  /** parent, depth, ratchet, carried */
  readonly expected: [string | undefined, number, boolean, string[]];
};

const OBSERVED = ["a/1.ts", "a/2.ts", "b/1.ts", "c/1.ts", "e/1.ts"];

function later(store: StateStore, prRef: string, lineageId: string, n: number) {
  recordPrLineage(store, {
    repo: REPO,
    prRef,
    lineageId,
    depth: 1,
    closedHeadSha: head(n),
    prodFiles: ["far/away.ts"],
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 100,
  });
  certify(store, prRef, "e/1.ts", head(n));
}

const FIXTURES: Fixture[] = [
  {
    row: "I17 parent recorded after (R3-F1)",
    setup: (s) => {
      close(s, "pr:10", head(1));
      close(s, "pr:11", head(11), { files: B });
      certify(s, "pr:11", "b/1.ts", head(11));
    },
    prRef: "pr:10",
    files: B,
    expected: [undefined, 0, false, []],
  },
  {
    row: "I18 parent recorded before",
    setup: (s) => {
      close(s, "pr:10", head(1));
      certify(s, "pr:10", "a/1.ts", head(1));
    },
    prRef: "pr:11",
    files: A,
    expected: ["pr:10", 1, true, ["a/1.ts"]],
  },
  {
    row: "I18 reopened root after its own descendant (same work)",
    setup: (s) => {
      close(s, "pr:10", head(1));
      close(s, "pr:11", head(11));
      certify(s, "pr:11", "a/1.ts", head(11));
    },
    prRef: "pr:10",
    files: A,
    expected: [undefined, 0, false, []],
  },
  {
    row: "I18 other repo",
    setup: (s) => {
      close(s, "pr:10", head(1), { repo: OTHER_REPO });
      certify(s, "pr:10", "a/1.ts", head(1), OTHER_REPO);
    },
    prRef: "pr:11",
    files: A,
    expected: [undefined, 0, false, []],
  },
  {
    row: "I18 different key",
    setup: (s) => {
      close(s, "pr:10", head(1));
      certify(s, "pr:10", "a/1.ts", head(1));
      close(s, "pr:50", head(5), { files: C });
      certify(s, "pr:50", "a/2.ts", head(5));
    },
    prRef: "pr:11",
    files: A,
    expected: ["pr:10", 1, true, ["a/1.ts"]],
  },
  {
    row: "I18 reused number, old work",
    setup: (s) => {
      close(s, "pr:10", head(1));
      close(s, "pr:11", head(11));
      certify(s, "pr:11", "a/1.ts", head(11));
      close(s, "pr:10", head(2), { files: B });
    },
    prRef: "pr:12",
    files: A,
    expected: ["pr:11", 2, true, ["a/1.ts"]],
  },
  {
    row: "I18 reused number, new work",
    setup: (s) => {
      close(s, "pr:10", head(1));
      close(s, "pr:11", head(11));
      certify(s, "pr:11", "a/1.ts", head(11));
      close(s, "pr:10", head(2), { files: B });
      certify(s, "pr:10", "b/1.ts", head(2));
    },
    prRef: "pr:13",
    files: B,
    expected: ["pr:10", 1, true, ["b/1.ts"]],
  },
  {
    row: "I19 reopened follow-up skips a later PR of its key",
    setup: (s) => {
      const key = close(s, "pr:10", head(1)).entry.lineageId;
      certify(s, "pr:10", "a/1.ts", head(1));
      close(s, "pr:11", head(11));
      later(s, "pr:12", key, 12);
    },
    prRef: "pr:11",
    files: A,
    expected: ["pr:10", 1, true, ["a/1.ts"]],
  },
];

for (const fixture of FIXTURES)
  void test(`${fixture.row}: starting and closing admit the same parent and donors`, (t) => {
    const viaStart = openTemp(t);
    fixture.setup(viaStart);
    const ok = lineageAccess(viaStart, {});
    const start = begin(ok, fixture.prRef, fixture.files);
    const parent = start.status === "lineage" ? start.parent : undefined;
    const fromStart = [
      parent?.prRef,
      start.depth,
      start.scopeRatchet,
      carried(ok, fixture.prRef, start, OBSERVED),
    ];
    assert.deepEqual([fixture.row, ...fromStart], [fixture.row, ...fixture.expected]);
    assert.equal(start.version, start.depth + 1);

    const viaClose = openTemp(t);
    fixture.setup(viaClose);
    const { entry, inference } = close(viaClose, fixture.prRef, head(99), { files: fixture.files });
    const closed: LineageStart = {
      status: "lineage",
      lineageId: entry.lineageId,
      depth: entry.depth,
      epoch: entry.epoch,
      version: entry.depth + 1,
      round: 1,
      scopeRatchet: entry.depth >= 1,
      ...(inference?.parent === undefined ? {} : { parent: inference.parent }),
    };
    const done = lineageAccess(viaClose, {});
    const fromClose = [
      inference?.parent?.prRef,
      entry.depth,
      closed.scopeRatchet,
      carried(done, fixture.prRef, closed, OBSERVED),
    ];
    assert.deepEqual([fixture.row, ...fromClose], [fixture.row, ...fromStart]);
    // A root start keeps the provisional id: it never carries another incarnation's key.
    if (parent === undefined) return assert.equal(KEY_RE.test(keyOf(start)), false);
    assert.deepEqual(
      [keyOf(start), entry.lineageId],
      [parent.lineageId, inference?.parent?.lineageId],
    );
  });
