// The merged PR's lineage (cases.md D5) on a temp git repo and a temp v4 store under the runner's
// TMPDIR. Python writes neither `pr_lineage` nor `certified_blobs`, so it is the oracle for the keys:
// the review row's `repo` (`_log_repo`) and `ref` (`_review_checkout_ref`), and the rows
// land-check accepts as the landing's evidence (`landing_ref_key`). A clean round certifies under
// its own row's keys, the closing records under the accepted round's keys, and Python reads the
// store back. A seeded run checks the best-effort contract (CRA #1329 P1-1) over 3,000 closings.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  openLineageReader,
  openStateStore,
  resolveLineageStart,
} from "../../../state-store/entry.ts";
import type { StateStore } from "../../../state-store/entry.ts";
import { closingKeys, mergedLineage, rangeMetrics } from "./entry.ts";
import type { MergedLineagePorts } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";
import {
  assertNote,
  certify,
  gitEnv,
  ISSUES,
  LABELS,
  LANDING,
  paths,
  python,
  repository,
  reviewRow,
  temp,
} from "./merged-lineage-harness.process.test.ts";
import type { Checkout, Keys, Stored } from "./merged-lineage-harness.process.test.ts";

const closer = (stateDb: string, cwd: string, nowMs = 3) =>
  mergedLineage({
    writer: () => ({ ok: true, store: openStateStore(stateDb, { nowMs: 1 }) }),
    metrics: rangeMetrics({ cwd, env: gitEnv }),
    nowMs: () => nowMs,
  });

void test("the closing seals what every accepted review spelling certified, as Python keys it (D5)", () => {
  const { cwd, write, commit } = repository("keys");
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  write("lib/b.ts", "export const b = 1;\n");
  write("docs/x.md", "notes\n");
  const head = commit("PR 12");
  const keys = python<Keys>({
    op: "keys",
    cwd,
    landing: LANDING,
    issues: ISSUES,
    labels: LABELS,
    base,
    head,
  });
  // Python accepts seven spellings of PR 12 and its linked issue, and rejects the other PRs.
  assert.deepEqual(
    keys.rows.map(([, accepted]) => accepted),
    [true, true, true, true, true, true, true, false, false],
  );
  assert.equal(keys.rows[2]?.[0], "https:-github.com-o-r-pull-12");
  const stateDbs = new Set<string>();
  for (const [index, [ref, accepted]] of keys.rows.entries()) {
    const stateDb = join(temp, `keys-${index}.sqlite`);
    stateDbs.add(stateDb);
    const row = reviewRow(keys.repo, ref, base, head);
    certify(stateDb, cwd, row);
    // Another PR certified at its own head never seals with this closing.
    const other = reviewRow(keys.repo, "github.com/o/r#13", base, head);
    if (ref !== "github.com/o/r#13") certify(stateDb, cwd, other);
    const evidence = accepted ? [row] : [];
    const found = closingKeys(evidence, head);
    if (found !== undefined) {
      const closing = { ...found, base, head, linkedIssues: ISSUES };
      assert.equal(closer(stateDb, cwd).record(closing), undefined);
    }
    const stored = python<Stored>({ op: "store", db: stateDb });
    if (!accepted) {
      assert.deepEqual(stored.lineage, [], ref);
      for (const blob of stored.blobs) assert.equal(blob.v, `${head}?`, ref);
      continue;
    }
    const [lineage, ...rest] = stored.lineage;
    assert.deepEqual(rest, [], ref);
    assert.deepEqual(
      [lineage?.repo, lineage?.pr_ref, lineage?.closed_head_sha, lineage?.prod_loc],
      [keys.repo, ref, head, keys.metrics.effective_loc],
    );
    assert.deepEqual(JSON.parse(String(lineage?.prod_files_json)), keys.metrics.prod_files);
    assert.deepEqual(JSON.parse(String(lineage?.linked_issues_json)), ISSUES);
    for (const blob of stored.blobs) {
      const sealed = blob.pr_ref === ref ? `${head}${String(lineage?.lineage_id)}` : `${head}?`;
      assert.equal(blob.v, sealed, `${ref} ${blob.pr_ref ?? ""}`);
    }
  }
  assert.equal(stateDbs.size, LABELS.length);
});

void test("keys from the receipt alone leave a URL-keyed review's certifications pending", () => {
  const { cwd, write, commit } = repository("receipt-keys");
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  write("lib/b.ts", "export const b = 1;\n");
  const head = commit("PR 12");
  const keys = python<Keys>({
    op: "keys",
    cwd,
    landing: LANDING,
    issues: ISSUES,
    labels: [LABELS[2]],
    base,
    head,
  });
  const ref = keys.rows[0]?.[0] ?? "";
  const stateDb = join(temp, "receipt-keys.sqlite");
  certify(stateDb, cwd, reviewRow(keys.repo, ref, base, head));
  const closing = { repo: keys.repo, prRef: LANDING, base, head, linkedIssues: ISSUES };
  assert.equal(closer(stateDb, cwd).record(closing), undefined);
  const stored = python<Stored>({ op: "store", db: stateDb });
  assert.deepEqual(
    stored.blobs.map((blob) => [blob.pr_ref, blob.v]),
    paths.map(() => [ref, `${head}?`]),
  );
});

void test("a follow-up PR starts at depth 1 from the closing, and a replay writes nothing", () => {
  const { cwd, write, commit } = repository("follow-up");
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  write("lib/b.ts", "export const b = 1;\n");
  const head = commit("PR 12");
  const stateDb = join(temp, "follow-up.sqlite");
  const ref = "https:-github.com-o-r-pull-12";
  certify(stateDb, cwd, reviewRow("r", ref, base, head));
  const closing = { repo: "r", prRef: ref, base, head, linkedIssues: ISSUES };
  assert.equal(closer(stateDb, cwd).record(closing), undefined);
  const before = python<Stored>({ op: "store", db: stateDb });
  assert.equal(closer(stateDb, cwd, 9).record(closing), undefined);
  assert.deepEqual(python<Stored>({ op: "store", db: stateDb }), before);
  const access = openLineageReader(stateDb, {});
  const start = resolveLineageStart(access, {
    repo: "r",
    prRef: "https:-github.com-o-r-pull-14",
    prodFiles: paths,
    prodLoc: 2,
    linkedIssues: ISSUES,
  });
  if (access.ok) access.store.close();
  assert.ok(start.status === "lineage", JSON.stringify(start));
  assert.deepEqual([start.depth, start.version, start.parent?.prRef], [1, 2, ref]);
});

void test("a store write that fails is a note, records nothing and leaves the certifications pending", () => {
  const { cwd, write, commit } = repository("refused");
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  write("lib/b.ts", "export const b = 1;\n");
  const head = commit("PR 12");
  const stateDb = join(temp, "refused.sqlite");
  certify(stateDb, cwd, reviewRow("r", "12", base, head));
  const store = openStateStore(stateDb, { nowMs: 1 });
  store.db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON pr_lineage
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  store.close();
  const note = closer(stateDb, cwd).record({
    repo: "r",
    prRef: "12",
    base,
    head,
    linkedIssues: [],
  });
  assertNote(note, "the state store write failed");
  const stored = python<Stored>({ op: "store", db: stateDb });
  assert.deepEqual(stored.lineage, []);
  assert.deepEqual(
    stored.blobs.map((blob) => blob.v),
    paths.map(() => `${head}?`),
  );
});

// Git's diagnostics name absolute paths and changed file names verbatim; the note names only its
// fixed cause, and nothing is recorded (#1604 R1).
type HostileGit = {
  readonly name: string;
  /** Changes the checkout before the head commit. */
  readonly change: (checkout: Checkout) => void;
  /** Changes the repository after the head commit. */
  readonly after: (cwd: string) => void;
  readonly cause: string;
};

const diffAll = (cwd: string) => {
  mkdirSync(join(cwd, ".git/info"), { recursive: true });
  writeFileSync(join(cwd, ".git/info/attributes"), "* diff\n");
};
const badInclude = (cwd: string) => {
  const bad = join(temp, "bad-include.config");
  writeFileSync(bad, "[[[ not a config\n");
  appendFileSync(join(cwd, ".git/config"), `[include]\n\tpath = ${bad}\n`);
};
const latin1 = ({ cwd }: Checkout) => {
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(
    Buffer.concat([Buffer.from(join(cwd, "src/")), Buffer.from([0xe9, 0x2e, 0x74])]),
    "x",
  );
};
const RANGE_FAILED = "the git range failed";
const HOSTILE_GIT: readonly HostileGit[] = [
  {
    name: "include",
    change: ({ write }) => write("src/a.ts", "export const a = 1;\n"),
    after: badInclude,
    cause: RANGE_FAILED,
  },
  {
    name: "newline",
    change: ({ write }) => write("a\nsecond-line.ts", "x\n"),
    after: diffAll,
    cause: RANGE_FAILED,
  },
  {
    name: "escape",
    change: ({ write }) => write("src/\u001b[31m.ts", "x\n"),
    after: diffAll,
    cause: RANGE_FAILED,
  },
  { name: "latin1", change: latin1, after: () => undefined, cause: "a changed path is not UTF-8" },
  { name: "latin1-diff", change: latin1, after: diffAll, cause: RANGE_FAILED },
];

void test("git's absolute paths, newlines, ESC and non-UTF-8 names never reach the note (#1604 R1)", () => {
  const stateDb = join(temp, "hostile-git.sqlite");
  for (const { name, change, after, cause } of HOSTILE_GIT) {
    const checkout = repository(`git-${name}`);
    checkout.write("README.md", "# r\n");
    const base = checkout.commit("base");
    change(checkout);
    const head = checkout.commit("PR 12");
    after(checkout.cwd);
    const closing = { repo: "r", prRef: name, base, head, linkedIssues: [] };
    assertNote(closer(stateDb, checkout.cwd).record(closing), cause, name);
  }
  assert.deepEqual(python<Stored>({ op: "store", db: stateDb }).lineage, []);
});

void test("a newer, locked or unopenable store names its fixed cause and records nothing (#1604 R1)", () => {
  const { cwd, write, commit } = repository("store-failures");
  write("README.md", "# r\n");
  const base = commit("base");
  write("src/a.ts", "export const a = 1;\n");
  const head = commit("PR 12");
  const range = rangeMetrics({ cwd, env: gitEnv });
  const record = (stateDb: string, overrides: Partial<MergedLineagePorts> = {}) =>
    mergedLineage({
      writer: () => ({ ok: true, store: openStateStore(stateDb, { nowMs: 1, busyTimeoutMs: 10 }) }),
      metrics: range,
      nowMs: () => 3,
      ...overrides,
    }).record({ repo: "r", prRef: "12", base, head, linkedIssues: [] });
  const newer = join(temp, "newer.sqlite");
  const locked = join(temp, "locked.sqlite");
  for (const stateDb of [newer, locked]) openStateStore(stateDb, { nowMs: 1 }).close();
  const raw = new DatabaseSync(newer);
  raw.exec("UPDATE meta SET schema_version = 5 WHERE singleton = 1");
  raw.close();
  assertNote(record(newer), "the state store has a newer or unknown schema");
  const holder = new DatabaseSync(locked);
  try {
    holder.exec("BEGIN EXCLUSIVE");
    assertNote(record(locked), "the state store is locked", "locked at open");
    holder.exec("ROLLBACK");
    // The lock is taken after the writer opened, so the write itself is refused.
    const lockFirst = (from: string, to: string) => {
      holder.exec("BEGIN EXCLUSIVE");
      return range(from, to);
    };
    assertNote(record(locked, { metrics: lockFirst }), "the state store is locked", "at write");
    holder.exec("ROLLBACK");
  } finally {
    holder.close();
  }
  const directory = join(temp, "store\n\u001b[31m");
  mkdirSync(directory);
  assertNote(record(directory), "the state store cannot be opened");
  for (const stateDb of [newer, locked])
    assert.deepEqual(python<Stored>({ op: "store", db: stateDb }).lineage, [], stateDb);
});

// The best-effort contract over seeded closings: each failure is a note and changes no row, a
// success writes exactly the closing's fields, and a replay of a recorded head writes nothing.
const HEADS = ["1", "2", "3"].map((digit) => digit.repeat(40));
const REFS = ["12", "PR-12", "https:-github.com-o-r-pull-12", "github.com/o/r#13"];
const FILESETS = [["src/a.ts"], ["src/a.ts", "lib/b.ts"], []];
const FAILURES = ["refuse", "open", "metrics", "utf8", "clock", "short", "tx", "close"] as const;
// The fixed cause each failure names, whatever value its port throws (#1604 R1, R2).
const CAUSES = {
  refuse: "AO_NO_DAEMON=1 turns lineage off",
  open: "the state store cannot be opened",
  metrics: RANGE_FAILED,
  utf8: "a changed path is not UTF-8",
  clock: "the clock failed",
  short: "the merged head is not a full object id",
  tx: "the state store write failed",
} as const;
const trap = () => {
  throw new Error("/abs/trap\n");
};
const THROWN: readonly unknown[] = [
  new Error("/abs/state.sqlite\n\u001b[31m"),
  Object.create(null),
  { toString: "oops" },
  new Proxy({}, { get: trap, has: trap, getPrototypeOf: trap }),
  "/abs\n",
];

type Failure = (typeof FAILURES)[number] | undefined;
type Seeded = {
  readonly failure: Failure;
  readonly thrown: unknown;
  readonly prodFiles: readonly string[];
  readonly loc: number;
  readonly closing: {
    readonly repo: string;
    readonly prRef: string;
    readonly base: string;
    readonly head: string;
    readonly linkedIssues: readonly string[];
  };
};

function seeded(gen: ReturnType<typeof generator>): Seeded {
  const failure = gen.maybe(0.35, () => gen.pick(FAILURES));
  const prodFiles = gen.pick(FILESETS);
  const loc = Math.floor(gen.next() * 50);
  const closing = {
    repo: gen.pick(["r", "s"]),
    prRef: gen.pick(REFS),
    base: "0".repeat(40),
    head: failure === "short" ? "abc" : gen.pick(HEADS),
    linkedIssues: gen.pick([[], ISSUES, ["github.com/o/r#5", "github.com/o/r#6"]]),
  };
  return { failure, thrown: gen.pick(THROWN), prodFiles, loc, closing };
}

/** Ports over the shared store that fail where `failure` says, counting closes. */
function failingPorts(pick: Seeded, shared: StateStore, nowMs: number) {
  const { failure, thrown, prodFiles, loc } = pick;
  const seen = { closed: 0 };
  const fail = (): never => {
    throw thrown;
  };
  const store: StateStore = {
    ...shared,
    tx: (fn) => (failure === "tx" ? fail() : shared.tx(fn)),
    close: () => {
      seen.closed += 1;
      if (failure === "close") throw new Error("close failed");
    },
  };
  const refused = { ok: false, reason: "daemon-disabled", detail: "/abs\n" } as const;
  const metrics = { prodFiles, allFiles: ["docs/x.md", ...prodFiles], prodLoc: loc };
  const ports: MergedLineagePorts = {
    writer: () =>
      failure === "refuse" ? refused : failure === "open" ? fail() : { ok: true, store },
    metrics: () => {
      if (failure === "metrics") fail();
      return failure === "utf8" ? undefined : { ...metrics, effectiveLoc: loc + 1 };
    },
    nowMs: () => (failure === "clock" ? fail() : nowMs),
  };
  return { seen, ports };
}

type Rows = Record<string, string | number>[];

const dump = (store: StateStore) =>
  store.db.prepare("SELECT * FROM pr_lineage ORDER BY repo, pr_ref").all() as Rows;

/** A recorded closing wrote exactly its fields, or nothing for a replay of the recorded head. */
function checkRecorded(
  expected: Map<string, Record<string, string | number>>,
  { closing, prodFiles, loc }: Seeded,
  [before, later]: readonly [Rows, Rows],
  label: string,
): boolean {
  const key = `${closing.repo}\0${closing.prRef}`;
  const known = expected.get(key);
  if (known?.closed_head_sha === closing.head) {
    assert.deepEqual(later, before, label);
    return true;
  }
  const row = later.find((item) => item.repo === closing.repo && item.pr_ref === closing.prRef);
  const files = prodFiles.length > 0 ? [...prodFiles].sort() : ["docs/x.md"];
  assert.deepEqual(
    [row?.closed_head_sha, row?.prod_files_json, row?.prod_loc, row?.linked_issues_json],
    [closing.head, JSON.stringify(files), loc + 1, JSON.stringify(closing.linkedIssues)],
    label,
  );
  if (row !== undefined) expected.set(key, row);
  assert.equal(later.length, before.length + (known === undefined ? 1 : 0), label);
  return false;
}

void test("3,000 seeded closings keep the best-effort contract and replay nothing (CRA #1329 P1-1)", () => {
  const gen = generator(617_95);
  const expected = new Map<string, Record<string, string | number>>();
  const counts = new Map<string, number>();
  const count = (outcome: string) => counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  const shared = openStateStore(join(temp, "seeded.sqlite"), { nowMs: 1 });
  try {
    for (let op = 0; op < 3000; op++) {
      const pick = seeded(gen);
      const { failure, closing } = pick;
      const { seen, ports } = failingPorts(pick, shared, 10 + op);
      const before = dump(shared);
      const note = mergedLineage(ports).record(closing);
      const later = dump(shared);
      const outcome = failure === undefined || failure === "close" ? "ok" : failure;
      count(outcome);
      const unopened = failure === "refuse" || failure === "open" || failure === "short";
      assert.equal(seen.closed, unopened ? 0 : 1, `op ${op}`);
      if (outcome !== "ok") {
        assertNote(note, CAUSES[outcome], `op ${op}`);
        assert.deepEqual(later, before, `op ${op}`);
        continue;
      }
      assert.equal(note, undefined, `op ${op}`);
      if (checkRecorded(expected, pick, [before, later], `op ${op}`)) count("replay");
    }
  } finally {
    shared.close();
  }
  // Every outcome is reached: each failure, fresh recordings and replays.
  for (const outcome of [...FAILURES.filter((name) => name !== "close"), "ok", "replay"])
    assert.ok((counts.get(outcome) ?? 0) >= 30, `${outcome}: ${counts.get(outcome) ?? 0}`);
});
