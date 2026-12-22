// B3b carry case table rows S1-S13 and S15-S21: a certification carries only under the
// incarnation it was sealed into (see the #1481 redesign and the B3b pull request description).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  collapseCertifiedBlobs,
  findCertifiedBlob,
  lineageAccess,
  openStateStore,
  recordCertifiedBlob,
  recordInferredLineage,
  recordPrLineage,
  resolveLineageStart,
  type LineageAccess,
  type LineageStart,
  type StateStore,
} from "./entry.ts";
import { recordCertifiedBlob as recordStored } from "./lineage.ts";

const REPO = "owner/repo";
const OTHER = "other/repo";
const work = (dir: string): string[] => [`${dir}/1.ts`, `${dir}/2.ts`, `${dir}/3.ts`];
const [A, B, C, D] = ["a", "b", "c", "d"].map(work) as [string[], string[], string[], string[]];
const head = (n: number): string => n.toString(16).padStart(40, "0");
const BLOB = "a".repeat(40);
const FP = "d".repeat(64);

function openTemp(t: TestContext): StateStore {
  const root = mkdtempSync(join(tmpdir(), "lineage-seal-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => store.close());
  return store;
}

function close(store: StateStore, prRef: string, closedHeadSha: string, files = A, repo = REPO) {
  return recordInferredLineage(store, {
    repo,
    prRef,
    prodFiles: files,
    prodLoc: 100,
    linkedIssues: [],
    closedHeadSha,
    nowMs: 100,
  });
}

const keyAt = (store: StateStore, prRef: string, at: string, files = A, repo = REPO): string =>
  close(store, prRef, at, files, repo).entry.lineageId;

function cert(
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

/** A row written outside the protocol: the lineage.ts writer stores any text verbatim. */
function craft(store: StateStore, prRef: string, path: string, verifiedHeadSha: string) {
  recordStored(store, {
    repo: REPO,
    prRef,
    path,
    blobSha: BLOB,
    depsFingerprint: FP,
    verifiedHeadSha,
    createdAtMs: 500,
  });
}

const begin = (access: LineageAccess, prRef: string, files = A, repo = REPO): LineageStart =>
  resolveLineageStart(access, { repo, prRef, prodFiles: files, prodLoc: 100, linkedIssues: [] });

function carried(
  access: LineageAccess,
  prRef: string,
  start: LineageStart,
  paths: string[],
  repo = REPO,
) {
  return collapseCertifiedBlobs(access, {
    repo,
    prRef,
    start,
    paths,
    observed: paths.map((path) => ({ path, blobSha: BLOB, depsFingerprint: FP })),
  }).certified;
}

/** The stored verified_head_sha: head + `?` while pending, + key once sealed, + `!` once void. */
const stored = (store: StateStore, prRef: string, path: string, repo = REPO): unknown =>
  store.db
    .prepare(
      "SELECT verified_head_sha AS v FROM certified_blobs WHERE repo=? AND pr_ref=? AND path=?",
    )
    .get(repo, prRef, path)?.v;

const keyOf = (start: LineageStart): string => (start.status === "lineage" ? start.lineageId : "");
const ALL = ["a/1.ts", "a/2.ts", "b/1.ts", "c/1.ts", "d/1.ts"];

void test("S1 close: a certification recorded before the closing is sealed into it and carries", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  const k1 = keyAt(store, "pr:10", head(1));
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(1) + k1);
  const child = begin(ok, "pr:11");
  assert.equal(keyOf(child), k1);
  const result = collapseCertifiedBlobs(ok, {
    repo: REPO,
    prRef: "pr:11",
    start: child,
    paths: ["a/1.ts"],
    observed: [{ path: "a/1.ts", blobSha: BLOB, depsFingerprint: FP }],
  });
  assert.deepEqual(result.carried, [
    { path: "a/1.ts", donorPrRef: "pr:10", verifiedHeadSha: head(1) },
  ]);
});

void test("S2 re-close: each incarnation carries only what was certified before its own closing", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  const k1 = keyAt(store, "pr:10", head(1));
  const old = begin(ok, "pr:20");
  cert(store, "pr:10", "a/2.ts", head(2));
  const k2 = keyAt(store, "pr:10", head(2));
  assert.notEqual(k2, k1);
  const child = begin(ok, "pr:21");
  assert.equal(keyOf(child), k2);
  assert.deepEqual(carried(ok, "pr:21", child, ALL), ["a/2.ts"]);
  assert.deepEqual(carried(ok, "pr:20", old, ALL), []);
});

for (const [row, files] of [
  ["S3 force-push back (B3-01)", A],
  ["S4 force-push back with another file set and base", B],
] as const)
  void test(`${row}: a closing back at an old head does not revive its certification`, (t) => {
    const store = openTemp(t);
    const ok = lineageAccess(store, {});
    cert(store, "pr:10", "a/1.ts", head(1));
    const k1 = keyAt(store, "pr:10", head(1));
    const stale = begin(ok, "pr:20");
    const k2 = keyAt(store, "pr:10", head(2));
    const k3 = keyAt(store, "pr:10", head(1), files);
    assert.equal(new Set([k1, k2, k3]).size, 3);
    const child = begin(ok, "pr:11", files);
    assert.equal(keyOf(child), k3);
    assert.deepEqual(carried(ok, "pr:11", child, ALL), []);
    // A start resolved under K1 matches the seal, but the donor's current key is K3.
    assert.equal(keyOf(stale), k1);
    assert.deepEqual(carried(ok, "pr:20", stale, ALL), []);
    assert.equal(stored(store, "pr:10", "a/1.ts"), head(1) + k1);
  });

void test("S5 force-push back, re-certified: the third life carries its own certification", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  close(store, "pr:10", head(1));
  close(store, "pr:10", head(2));
  cert(store, "pr:10", "a/1.ts", head(1));
  const k3 = keyAt(store, "pr:10", head(1));
  assert.deepEqual(carried(ok, "pr:11", begin(ok, "pr:11"), ALL), ["a/1.ts"]);
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(1) + k3);
});

void test("S6 a number reused over four lives carries only each life's certification", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const lives: [string[], number, string][] = [
    [A, 1, "a/1.ts"],
    [B, 2, "b/1.ts"],
    [C, 3, "c/1.ts"],
    [D, 1, "d/1.ts"],
  ];
  const keys = lives.map(([files, n, path], i) => {
    cert(store, "pr:10", path, head(n));
    const key = keyAt(store, "pr:10", head(n), files);
    const child = begin(ok, `pr:2${i}`, files);
    assert.deepEqual([i, keyOf(child), carried(ok, `pr:2${i}`, child, ALL)], [i, key, [path]]);
    return key;
  });
  assert.equal(new Set(keys).size, 4);
});

void test("S7 a certification recorded after the closing never carries into another PR", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", head(1));
  cert(store, "pr:10", "a/1.ts", head(1));
  const first = begin(ok, "pr:11");
  assert.deepEqual(carried(ok, "pr:11", first, ["a/1.ts"]), []);
  assert.equal(stored(store, "pr:10", "a/1.ts"), `${head(1)}?`);
  // A closed PR cannot reuse its own pending certification either.
  assert.deepEqual(carried(ok, "pr:10", begin(ok, "pr:10"), ["a/1.ts"]), []);
  keyAt(store, "pr:10", head(2));
  assert.equal(stored(store, "pr:10", "a/1.ts"), `${head(1)}!`);
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ["a/1.ts"]), []);
  assert.deepEqual(carried(ok, "pr:11", first, ["a/1.ts"]), []);
});

void test("S8 the same key back at the same head is the same commit of one lineage", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const key = keyAt(store, "pr:10", head(1));
  cert(store, "pr:11", "a/1.ts", head(11));
  for (const n of [11, 12, 11]) assert.equal(keyAt(store, "pr:11", head(n)), key);
  assert.equal(stored(store, "pr:11", "a/1.ts"), head(11) + key);
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ALL), ["a/1.ts"]);
});

void test("S9 a sibling donates only to PRs first recorded after it", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const key = keyAt(store, "pr:10", head(1));
  cert(store, "pr:11", "a/1.ts", head(11));
  assert.equal(keyAt(store, "pr:11", head(11)), key);
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ALL), ["a/1.ts"]);
  // pr:12 is recorded first; a later sibling of its key (not a match) is sealed after it.
  assert.equal(keyAt(store, "pr:12", head(12)), key);
  recordPrLineage(store, {
    repo: REPO,
    prRef: "pr:13",
    lineageId: key,
    depth: 1,
    closedHeadSha: head(13),
    prodFiles: ["far/away.ts"],
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 100,
  });
  craft(store, "pr:13", "a/2.ts", head(13) + key);
  const reopened = begin(ok, "pr:12");
  assert.equal(keyOf(reopened), key);
  assert.deepEqual(carried(ok, "pr:12", reopened, ALL), ["a/1.ts"]);
  assert.deepEqual(carried(ok, "pr:14", begin(ok, "pr:14"), ALL), ["a/1.ts", "a/2.ts"]);
});

void test("S10 a closing seals only its own repo, and repos never donate to each other", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1), OTHER);
  close(store, "pr:10", head(1));
  assert.equal(stored(store, "pr:10", "a/1.ts", OTHER), `${head(1)}?`);
  const other = keyAt(store, "pr:10", head(1), A, OTHER);
  assert.equal(stored(store, "pr:10", "a/1.ts", OTHER), head(1) + other);
  assert.deepEqual(carried(ok, "pr:11", begin(ok, "pr:11"), ALL), []);
  const there = begin(ok, "pr:11", A, OTHER);
  assert.deepEqual(carried(ok, "pr:11", there, ALL, OTHER), ["a/1.ts"]);
});

void test("S11 only the exact seal of the donor's current key and head carries", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const key = keyAt(store, "pr:10", head(1));
  const foreign = keyAt(store, "pr:50", head(5), C);
  const rows: [string, string, boolean][] = [
    ["x/bare.ts", head(1), false],
    ["x/tilde.ts", `${head(1)}~`, false],
    ["x/pending.ts", `${head(1)}?`, false],
    ["x/void.ts", `${head(1)}!`, false],
    ["x/sealed-pending.ts", `${head(1) + key}?`, false],
    ["x/foreign.ts", head(1) + foreign, false],
    ["x/twice.ts", head(1) + key + key, false],
    ["x/short.ts", head(1) + key.slice(0, -1), false],
    ["x/upper.ts", head(1) + key.toUpperCase(), false],
    ["x/abbrev.ts", head(1).slice(0, 7) + key, false],
    ["x/other-head.ts", head(2) + key, false],
    ["x/exact.ts", head(1) + key, true],
  ];
  for (const [path, verified] of rows) craft(store, "pr:10", path, verified);
  // A row of the key written directly with an abbreviated closed head never binds a seal.
  recordPrLineage(store, {
    repo: REPO,
    prRef: "pr:70",
    lineageId: key,
    depth: 1,
    closedHeadSha: "abc1234",
    prodFiles: ["far/away.ts"],
    prodLoc: 100,
    linkedIssues: [],
    nowMs: 100,
  });
  craft(store, "pr:70", "x/short-head.ts", `abc1234${key}`);
  rows.push(["x/short-head.ts", "", false]);
  const child = begin(ok, "pr:11");
  const paths = rows.map(([path]) => path);
  const admitted = rows.filter(([, , carries]) => carries).map(([path]) => path);
  assert.deepEqual(carried(ok, "pr:11", child, paths), admitted);
});

void test("S12-S13 a closing seals only its own PR, and a replay seals nothing", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  cert(store, "pr:11", "a/2.ts", head(11));
  const key = keyAt(store, "pr:10", head(1));
  assert.deepEqual(
    [stored(store, "pr:10", "a/1.ts"), stored(store, "pr:11", "a/2.ts")],
    [head(1) + key, `${head(11)}?`],
  );
  cert(store, "pr:10", "a/3.ts", head(1));
  const replay = close(store, "pr:10", head(1), B);
  assert.deepEqual([replay.entry.lineageId, replay.inference], [key, undefined]);
  assert.equal(stored(store, "pr:10", "a/3.ts"), `${head(1)}?`);
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ALL), ["a/1.ts"]);
});

void test("S15 upgrade: a legacy row from before B3b never seals or carries (B3b-01)", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const k1 = keyAt(store, "pr:10", head(1));
  const k2 = keyAt(store, "pr:10", head(2));
  // The entry.ts writer before B3b stored the bare head, and no closing touched it.
  craft(store, "pr:10", "a/1.ts", head(1));
  const k3 = keyAt(store, "pr:10", head(1));
  assert.equal(new Set([k1, k2, k3]).size, 3);
  const child = begin(ok, "pr:11");
  assert.equal(keyOf(child), k3);
  assert.deepEqual(carried(ok, "pr:11", child, ALL), []);
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(1));
});

void test("S16 a closing at another head voids a pending certification for good (B3b-02)", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const [workA, workB] = [
    [...A, "c.ts"],
    [...B, "c.ts"],
  ];
  const ka = keyAt(store, "pr:20", head(20), workA);
  const kb = keyAt(store, "pr:30", head(30), workB);
  assert.equal(keyAt(store, "pr:10", head(1), workA), ka);
  cert(store, "pr:10", "c.ts", head(1));
  assert.equal(keyAt(store, "pr:10", head(2), workB), kb);
  const afterOtherHead = stored(store, "pr:10", "c.ts");
  assert.equal(keyAt(store, "pr:10", head(1), workB), kb);
  const child = begin(ok, "pr:11", workB);
  assert.equal(keyOf(child), kb);
  assert.deepEqual(
    [afterOtherHead, carried(ok, "pr:11", child, ["c.ts", ...ALL]), stored(store, "pr:10", "c.ts")],
    [`${head(1)}!`, [], `${head(1)}!`],
  );
});

void test("S17 a found certification copied to another path stays pending (B3b-03)", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  cert(store, "pr:10", "a/1.ts", head(1));
  const key = keyAt(store, "pr:10", head(1));
  const query = { repo: REPO, prRef: "pr:10", path: "a/1.ts", blobSha: BLOB, depsFingerprint: FP };
  const found = findCertifiedBlob(store, query);
  assert.ok(found);
  recordCertifiedBlob(store, { ...found, path: "a/2.ts" });
  assert.deepEqual(
    [
      found.verifiedHeadSha,
      stored(store, "pr:10", "a/1.ts"),
      stored(store, "pr:10", "a/2.ts"),
      carried(ok, "pr:11", begin(ok, "pr:11"), ALL),
    ],
    [head(1), head(1) + key, `${head(1)}?`, ["a/1.ts"]],
  );
});

void test("S18 the entry.ts writer takes only a full head OID (B3b-03)", (t) => {
  const store = openTemp(t);
  const key = keyAt(store, "pr:10", head(1));
  const refused: unknown[] = [
    head(1) + key,
    `${head(1)}?`,
    `${head(1)}!`,
    head(1).slice(0, 7),
    `${head(1)}0`,
    "A".repeat(40),
    7,
    undefined,
  ];
  for (const verifiedHeadSha of refused)
    assert.throws(() => cert(store, "pr:10", "a/1.ts", verifiedHeadSha as string), RangeError);
  assert.equal(stored(store, "pr:10", "a/1.ts"), undefined);
  // The reader strips exactly one state suffix from a full OID; anything else is returned as is.
  const long = "f".repeat(64);
  const states: [string, string][] = [
    [`${head(1)}?`, head(1)],
    [`${head(1)}!`, head(1)],
    [head(1) + key, head(1)],
    [`${long}?`, long],
    [head(1), head(1)],
    [head(1) + key + key, head(1) + key + key],
    [`x${head(1)}?`, `x${head(1)}?`],
    [`${head(1)}0?`, `${head(1)}0?`],
    [`${head(1)}?!`, `${head(1)}?!`],
  ];
  const query = { repo: REPO, prRef: "pr:20", blobSha: BLOB, depsFingerprint: FP };
  const found = states.map(([value], i) => {
    craft(store, "pr:20", `s/${i}.ts`, value);
    return findCertifiedBlob(store, { ...query, path: `s/${i}.ts` })?.verifiedHeadSha;
  });
  assert.deepEqual(
    found,
    states.map(([, clean]) => clean),
  );
});

void test("S19 a PR without a row reuses only its pending certifications", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  craft(store, "pr:10", "a/1.ts", head(1));
  craft(store, "pr:10", "a/3.ts", `${head(1)}!`);
  craft(store, "pr:10", "b/1.ts", `${head(1)}~${"0".repeat(32)}`);
  craft(store, "pr:10", "c/1.ts", `${head(1).slice(0, 7)}?`);
  cert(store, "pr:10", "a/2.ts", head(1));
  const paths = ["a/1.ts", "a/2.ts", "a/3.ts", "b/1.ts", "c/1.ts"];
  const result = collapseCertifiedBlobs(ok, {
    repo: REPO,
    prRef: "pr:10",
    start: begin(ok, "pr:10"),
    paths,
    observed: paths.map((path) => ({ path, blobSha: BLOB, depsFingerprint: FP })),
  });
  assert.deepEqual(result.carried, [
    { path: "a/2.ts", donorPrRef: "pr:10", verifiedHeadSha: head(1) },
  ]);
});

void test("S20 a voided certification stays void when its PR returns to that head", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  close(store, "pr:10", head(5));
  cert(store, "pr:10", "a/1.ts", head(1));
  close(store, "pr:10", head(2));
  const afterOtherHead = stored(store, "pr:10", "a/1.ts");
  close(store, "pr:10", head(1));
  assert.deepEqual(
    [
      afterOtherHead,
      stored(store, "pr:10", "a/1.ts"),
      carried(ok, "pr:11", begin(ok, "pr:11"), ALL),
    ],
    [`${head(1)}!`, `${head(1)}!`, []],
  );
  // Re-certifying replaces the void row; the next closing at that head seals it.
  cert(store, "pr:10", "a/1.ts", head(3));
  const key = keyAt(store, "pr:10", head(3));
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(3) + key);
  assert.deepEqual(carried(ok, "pr:12", begin(ok, "pr:12"), ALL), ["a/1.ts"]);
});

void test("S21 a closing under a lineage without an allocated key voids its pending rows", (t) => {
  const hex = "e".repeat(32);
  const ids = [
    "lin-raw",
    `x~${hex}`,
    `~${hex}x`,
    `~${hex.slice(1)}`,
    `~${hex.toUpperCase()}`,
    "!",
    "?",
  ];
  for (const lineageId of ids) {
    const store = openTemp(t);
    const ok = lineageAccess(store, {});
    recordPrLineage(store, {
      repo: REPO,
      prRef: "pr:60",
      lineageId,
      depth: 0,
      closedHeadSha: head(60),
      prodFiles: A,
      prodLoc: 100,
      linkedIssues: [],
      nowMs: 100,
    });
    cert(store, "pr:10", "a/1.ts", head(1));
    assert.deepEqual([lineageId, keyAt(store, "pr:10", head(1))], [lineageId, lineageId]);
    assert.deepEqual([lineageId, stored(store, "pr:10", "a/1.ts")], [lineageId, `${head(1)}!`]);
    // A child of that lineage inherits the id, never a void row (the id may even be `!`).
    const child = begin(ok, "pr:11");
    const got = [keyOf(child), carried(ok, "pr:11", child, ["a/1.ts"])];
    assert.deepEqual([lineageId, ...got], [lineageId, lineageId, []]);
  }
});

void test("S22 a closing settles only the exact pending shape; any other value stays verbatim (B3b-04)", (t) => {
  const store = openTemp(t);
  const ok = lineageAccess(store, {});
  const fakeKey = `~${"e".repeat(32)}`;
  const kept = [
    "legacy?",
    "x?",
    "?",
    `${"A".repeat(40)}?`,
    `${head(1).toUpperCase().replace("1", "F")}?`,
    `${head(1).slice(1)}?`,
    `${head(1)}0?`,
    `${"b".repeat(65)}?`,
    `${head(1)}?${fakeKey}?`,
    `${head(1)}??`,
    `${head(1)}!?`,
    `${head(1)}${fakeKey}?`,
  ];
  const paths = kept.map((_value, index) => `k/${String(index)}.ts`);
  kept.forEach((value, index) => craft(store, "pr:10", paths[index] ?? "", value));
  cert(store, "pr:10", "a/1.ts", head(1));
  cert(store, "pr:10", "a/2.ts", "c".repeat(64));
  const verbatim = (): void => {
    assert.deepEqual(
      paths.map((path) => stored(store, "pr:10", path)),
      kept,
    );
    const found = paths.map(
      (path) =>
        findCertifiedBlob(store, {
          repo: REPO,
          prRef: "pr:10",
          path,
          blobSha: BLOB,
          depsFingerprint: FP,
        })?.verifiedHeadSha,
    );
    assert.deepEqual(found, kept);
  };
  // Before its first closing the PR reuses only its exact pending rows.
  assert.deepEqual(carried(ok, "pr:10", begin(ok, "pr:10"), [...paths, "a/1.ts"]), ["a/1.ts"]);
  const k1 = keyAt(store, "pr:10", head(1));
  verbatim();
  assert.deepEqual(
    [stored(store, "pr:10", "a/1.ts"), stored(store, "pr:10", "a/2.ts")],
    [head(1) + k1, `${"c".repeat(64)}!`],
  );
  const child = begin(ok, "pr:11");
  assert.deepEqual(carried(ok, "pr:11", child, [...paths, "a/1.ts", "a/2.ts"]), ["a/1.ts"]);
  verbatim();
  keyAt(store, "pr:10", head(2));
  verbatim();
  assert.equal(stored(store, "pr:10", "a/1.ts"), head(1) + k1);
});
