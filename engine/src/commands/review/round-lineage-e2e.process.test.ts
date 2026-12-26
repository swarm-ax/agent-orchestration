// review-round end to end with the real lineage ports (cases.md LW1, LW2, LW4-LW6b, LW8): the
// command reviews a real range of a temp checkout against --base, records the turn through the real
// recordReview under the SQLite reviews lock, then certifies a clean round into a temp v4 store under
// its own row's repo and ref, for every spelling Python's `_review_checkout_ref` records, the
// canonical URL's included (#1591). A follow-up PR's first round starts one deeper. Lineage prints
// nothing on stdout, and without a store it changes no row. A clean round certifies nothing while an
// earlier round's security finding stays open, whether it reviews the same head or a delta, or an
// author's run resolves it (CRA P1-1, A1b D4).
import assert from "node:assert/strict";
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { LINEAGE_ACTIONS, openStateStore, recordInferredLineage } from "../../state-store/entry.ts";
import { ISSUES, LABELS, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import type { Row } from "./entry.ts";
import {
  certified,
  clean,
  namespaces,
  NOTICE,
  paths,
  pr,
  ranged,
  run,
  stateOf,
  v4,
} from "./round-e2e-harness.process.test.ts";
import type { Run } from "./round-e2e-harness.process.test.ts";

void test("a clean first round certifies its production blobs under its own row's keys, after the append (LW4, LW8)", () => {
  const { cwd, base, head, keys } = pr("e2e-keys");
  const range = { cwd, base, head };
  const flags = ranged(base, head);
  const all = namespaces(
    cwd,
    LABELS.flatMap((label) => [clean(label, ...flags), clean(label, ...flags)]),
  );
  for (const [index, [ref]] of keys.rows.entries()) {
    const label = LABELS[index] ?? "";
    const [withLineage, plain] = [all[2 * index], all[2 * index + 1]] as [Row, Row];
    const stateDb = v4(`e2e-keys-${index}.sqlite`);
    const state = stateOf(keys.repo, ref);
    const got = run(withLineage, state, range, { AO_DAEMON_STATE_STORE: stateDb });
    const without = run(plain, state, range);
    assert.deepEqual([got.rc, got.warned, got.events], [0, [], ["appended 0", "finish 2"]], label);
    // Lineage prints nothing on stdout, and a root PR's row is the row without it.
    assert.deepEqual(got.out, without.out, label);
    assert.deepEqual(got.ledger, without.ledger, label);
    const [row] = got.ledger;
    assert.deepEqual([row?.repo, row?.ref], [keys.repo, ref], label);
    // The range is the checkout's, as reviewed_range reads it, under the reviews lock Python shares.
    const fields = [row?.base, row?.head, row?.dirty, row?.evidence];
    assert.deepEqual(fields, [base, head, false, ["e2e-report"]], label);
    const lock = lstatSync(`${String(withLineage.ledger)}.reviews.lock.sqlite`);
    assert.equal(lock.mode & 0o777, 0o600, label);
    assert.deepEqual(
      certified(stateDb),
      paths.map((path) => [keys.repo, ref, path, `${head}?`]),
      label,
    );
  }
  // The canonical URL is recorded as Python's checkout ref spells it, never normalized.
  assert.equal(keys.rows[2]?.[0], "https:-github.com-o-r-pull-12");
});

void test("a follow-up PR's first round starts one deeper than the PR its parent closed as (LW1, LW8)", () => {
  const { cwd, base, head, keys, write, commit } = pr("e2e-follow-up");
  const stateDb = v4("e2e-follow-up.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const [refA = "", refB = ""] = [keys.rows[2]?.[0], keys.rows[7]?.[0]];
  const [a] = namespaces(cwd, [clean(LABELS[2] ?? "", ...ranged(base, head))]) as [Row];
  assert.equal(run(a, stateOf(keys.repo, refA), { cwd, base, head }, env).rc, 0);
  // A's closing (B6g2b stands in) seals A's blobs under the keys A's round recorded.
  const store = openStateStore(stateDb, { nowMs: 3 });
  const closing = {
    repo: keys.repo,
    prRef: refA,
    prodFiles: paths,
    prodLoc: 2,
    linkedIssues: ISSUES,
  };
  recordInferredLineage(store, { ...closing, closedHeadSha: head, nowMs: 3 });
  store.close();
  write("lib/b.ts", "export const b = 2;\n");
  const headB = commit("PR 13");
  const [b] = namespaces(cwd, [clean(LABELS[7] ?? "", ...ranged(base, headB))]) as [Row];
  const got = run(b, stateOf(keys.repo, refB), { cwd, base, head: headB }, env);
  assert.deepEqual([got.rc, got.warned], [0, []]);
  assert.equal(got.ledger[0]?.lineage_depth, 1);
  assert.deepEqual(
    certified(stateDb).filter(([, prRef]) => prRef === refB),
    paths.map((path) => [keys.repo, refB, path, `${headB}?`]),
  );
});

void test("lineage off or a broken store keeps the row and says why once; findings certify nothing (LW2, LW5, LW6b)", () => {
  const { cwd, base, head, keys } = pr("e2e-off");
  const range = { cwd, base, head };
  const ref = keys.rows[3]?.[0] ?? "";
  const findings = [
    "--ref",
    "12",
    "--run-id",
    "r1",
    "--result",
    "findings",
    "--finding-class",
    "security=1",
    ...ranged(base, head),
  ];
  const ranges = ranged(base, head);
  const [plain, none, off, broken, found] = namespaces(cwd, [
    clean("12", ...ranges),
    clean("12", ...ranges),
    clean("12", ...ranges),
    clean("12", ...ranges),
    findings,
  ]) as [Row, Row, Row, Row, Row];
  const state = stateOf(keys.repo, ref);
  const without = run(plain, state, range);
  const missing = run(none, state, range, { HOME: "" });
  assert.deepEqual(missing.warned, [`${NOTICE} (no state store is configured)`]);
  assert.deepEqual([missing.ledger, missing.out], [without.ledger, without.out]);
  const stateDb = v4("e2e-off.sqlite");
  const disabled = run(off, state, range, { AO_DAEMON_STATE_STORE: stateDb, AO_NO_DAEMON: "1" });
  assert.deepEqual(disabled.warned, [`${NOTICE} (AO_NO_DAEMON=1 turns lineage off)`]);
  assert.deepEqual(certified(stateDb), []);
  const file = join(temp, "e2e-broken.sqlite");
  writeFileSync(file, "not a database\n");
  const bytes = readFileSync(file);
  const bad = run(broken, state, range, { AO_DAEMON_STATE_STORE: file }, null);
  assert.deepEqual(bad.warned, [
    `${NOTICE} (the state store cannot be opened); action: ${LINEAGE_ACTIONS.unreadable}`,
  ]);
  assert.deepEqual([bad.ledger, bad.out], [without.ledger, without.out]);
  assert.deepEqual(readFileSync(file), bytes);
  for (const path of [file + "-wal", "file:/invalid", temp + "/missing/../store.db"]) {
    const [args] = namespaces(cwd, [clean("12", ...ranges)]);
    assert.ok(args);
    const refused = run(args, state, range, { AO_DAEMON_STATE_STORE: path }, null);
    assert.deepEqual([refused.rc, refused.ledger, refused.out], [0, without.ledger, without.out]);
    assert.equal(refused.warned.length, 1);
    assert.equal(refused.warned[0]?.includes("action:"), true);
  }
  const blocked = run(found, state, range, { AO_DAEMON_STATE_STORE: stateDb });
  assert.deepEqual([blocked.rc, blocked.warned], [0, []]);
  assert.deepEqual(certified(stateDb), []);
});

const findings = (id: string, ...range: string[]) => [
  "--ref",
  "PR-12",
  "--run-id",
  id,
  "--result",
  "findings",
  "--finding-class",
  "security=1",
  ...range,
];
const cleanRound = (id: string, ...range: string[]) => [
  "--ref",
  "PR-12",
  "--run-id",
  id,
  "--result",
  "clean",
  ...range,
];

/** The rounds' namespaces on the first one's ledger. */
function oneLedger(cwd: string, argvs: readonly (readonly string[])[]): Row[] {
  const parsed = namespaces(cwd, argvs);
  return parsed.map((ns) => ({ ...ns, ledger: parsed[0]?.ledger }));
}

void test("a clean round of the same head certifies nothing while the first round's security finding stays open, nor does an author's run that resolves it (LW4, CRA P1-1 F1, A1b D4)", () => {
  const { cwd, base, head, keys } = pr("e2e-second");
  const stateDb = v4("e2e-second.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const ref = keys.rows[5]?.[0] ?? "";
  const flags = ranged(base, head);
  const rounds = oneLedger(cwd, [
    findings("r1", ...flags),
    cleanRound("r2", ...flags),
    cleanRound("r3", ...flags, "--resolves", "r1"),
    cleanRound("r4", ...flags),
  ]);
  const range = { cwd, base, head };
  const state = stateOf(keys.repo, ref);
  const [one, two, three, four] = rounds as [Row, Row, Row, Row];
  const first = run(one, state, range, env);
  assert.deepEqual([first.rc, first.earlier, certified(stateDb)], [0, [0], []]);
  const open = run(two, state, range, env);
  assert.deepEqual([open.rc, open.warned, open.earlier, certified(stateDb)], [0, [], [1], []]);
  // The round reads the ledger's author runs (A1b D4): r3 is the implementer's, so its resolution
  // counts for nothing, and r1's finding stays open for r4 too.
  const done = { event: "complete", repo: keys.repo, ref, run_id: "r3", role: "implementer" };
  appendFileSync(
    String(one.ledger),
    `${JSON.stringify({ ts: "2026-01-01T00:00:00+00:00", ...done })}\n`,
  );
  const resolved = run(three, state, range, env);
  assert.deepEqual([resolved.rc, resolved.warned, resolved.earlier], [0, [], [2]]);
  assert.deepEqual(certified(stateDb), []);
  const after = run(four, state, range, env);
  assert.deepEqual([after.rc, after.warned, after.earlier], [0, [], [3]]);
  assert.deepEqual(
    after.ledger.map((row) => [row.event, row.run_id, row.resolves ?? []]),
    [
      ["review-round", "r1", []],
      ["review-round", "r2", []],
      ["complete", "r3", []],
      ["review-round", "r3", ["r1"]],
      ["review-round", "r4", []],
    ],
  );
  assert.deepEqual(certified(stateDb), []);
});

void test("an author's row written after a resolving round does not retract what it certified (A1b D4, B7)", () => {
  const { cwd, base, head, keys } = pr("e2e-late-author");
  const stateDb = v4("e2e-late-author.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const ref = keys.rows[5]?.[0] ?? "";
  const flags = ranged(base, head);
  const [one, two, three] = oneLedger(cwd, [
    findings("r1", ...flags),
    cleanRound("r2", ...flags, "--resolves", "r1"),
    cleanRound("r3", ...flags),
  ]) as [Row, Row, Row];
  const range = { cwd, base, head };
  const state = stateOf(keys.repo, ref);
  assert.equal(run(one, state, range, env).rc, 0);
  const resolved = run(two, state, range, env);
  assert.deepEqual([resolved.rc, resolved.warned, resolved.earlier], [0, [], [1]]);
  const blobs = paths.map((path) => [keys.repo, ref, path, `${head}?`]);
  assert.deepEqual(certified(stateDb), blobs);
  // Python judges at landing; B7 must re-judge. The round judged r2 when no row named its author.
  const done = { event: "complete", repo: keys.repo, ref, run_id: "r2", role: "implementer" };
  appendFileSync(
    String(one.ledger),
    `${JSON.stringify({ ts: "2026-01-01T00:00:00+00:00", ...done })}\n`,
  );
  const after = run(three, state, range, env);
  assert.deepEqual([after.rc, after.warned, after.earlier], [0, [], [2]]);
  assert.deepEqual(certified(stateDb), blobs);
});

void test("a clean delta from the findings round's head certifies nothing without --resolves (CRA P1-1)", () => {
  const { cwd, base, head, keys, write, commit } = pr("e2e-delta");
  write("src/a.ts", "export const a = 2;\n");
  const fixed = commit("fix");
  const stateDb = v4("e2e-delta.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const ref = keys.rows[5]?.[0] ?? "";
  const [one, two] = oneLedger(cwd, [
    findings("r1", ...ranged(base, head)),
    cleanRound("r2", ...ranged(base, fixed), "--delta-from", head),
  ]) as [Row, Row];
  const state = stateOf(keys.repo, ref);
  assert.equal(run(one, state, { cwd, base, head }, env).rc, 0);
  const delta = run(two, state, { cwd, base, head: fixed }, env);
  assert.deepEqual([delta.rc, delta.warned, delta.earlier], [0, [], [1]]);
  assert.deepEqual(
    delta.ledger.map((row) => [row.run_id, row.head, row.delta_from ?? null]),
    [
      ["r1", head, null],
      ["r2", fixed, head],
    ],
  );
  assert.deepEqual(certified(stateDb), []);
});

void test("a clean round certifies nothing while an earlier clean round's follow-ups block before the cap (CRA P1-1 F4)", () => {
  const { cwd, base, head, keys } = pr("e2e-followups");
  const stateDb = v4("e2e-followups.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const ref = keys.rows[5]?.[0] ?? "";
  const flags = ranged(base, head);
  const [one, two] = oneLedger(cwd, [
    [...cleanRound("r1", ...flags), "--finding-class", "follow-up=1"],
    cleanRound("r2", ...flags),
  ]) as [Row, Row];
  const plain = stateOf(keys.repo, ref);
  const options = { ...plain.options.checkout, block_followups_before_cap: true };
  const state = { ...plain, options: { checkout: options, target: options, none: options } };
  const range = { cwd, base, head };
  assert.equal(run(one, state, range, env).rc, 0);
  const second = run(two, state, range, env);
  assert.deepEqual([second.rc, second.warned, second.earlier], [0, [], [1]]);
  assert.deepEqual(
    second.ledger.map((row) => [row.run_id, row.result, row.finding_classes ?? null]),
    [
      ["r1", "clean", { "follow-up": 1 }],
      ["r2", "clean", null],
    ],
  );
  assert.deepEqual(certified(stateDb), []);
});

void test("a clean round certifies nothing while a clean round's follow-ups on an earlier range block, though only docs changed between them (CRA P1-1 F7)", () => {
  const { cwd, base, head, keys, write, commit } = pr("e2e-text-only");
  write("docs/x.md", "# x\n");
  const docs = commit("docs");
  const stateDb = v4("e2e-text-only.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const ref = keys.rows[5]?.[0] ?? "";
  const [one, two] = oneLedger(cwd, [
    [...cleanRound("r1", ...ranged(base, head)), "--finding-class", "follow-up=1"],
    cleanRound("r2", ...ranged(base, docs)),
  ]) as [Row, Row];
  const plain = stateOf(keys.repo, ref);
  const options = {
    ...plain.options.checkout,
    block_followups_before_cap: true,
    text_only_paths: ["docs/"],
  };
  const state = { ...plain, options: { checkout: options, target: options, none: options } };
  assert.equal(run(one, state, { cwd, base, head }, env).rc, 0);
  const second = run(two, state, { cwd, base, head: docs }, env);
  assert.deepEqual([second.rc, second.warned, second.earlier], [0, [], [1]]);
  assert.deepEqual(
    second.ledger.map((row) => [row.run_id, row.head, row.finding_classes ?? null]),
    [
      ["r1", head, { "follow-up": 1 }],
      ["r2", docs, null],
    ],
  );
  assert.deepEqual(certified(stateDb), []);
});

void test("a clean review of another range certifies once a run other than an author's resolves r1 (CRA P1-1, A1b D4)", () => {
  const { cwd, base, head, keys, write, commit } = pr("e2e-resolved");
  write("src/a.ts", "export const a = 2;\n");
  const fixed = commit("fix");
  const stateDb = v4("e2e-resolved.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const ref = keys.rows[5]?.[0] ?? "";
  const [one, two, three] = oneLedger(cwd, [
    findings("r1", ...ranged(base, head)),
    cleanRound("r2", ...ranged(base, fixed), "--resolves", "r1"),
    cleanRound("r3", ...ranged(base, fixed), "--resolves", "r1"),
  ]) as [Row, Row, Row];
  const state = stateOf(keys.repo, ref);
  assert.equal(run(one, state, { cwd, base, head }, env).rc, 0);
  // r2 is the implementer's run: its resolution counts for nothing.
  const done = { event: "select", repo: keys.repo, ref, run_id: "r2", role: "implementer" };
  appendFileSync(
    String(one.ledger),
    `${JSON.stringify({ ts: "2026-01-01T00:00:00+00:00", ...done })}\n`,
  );
  const authored = run(two, state, { cwd, base, head: fixed }, env);
  assert.deepEqual([authored.rc, authored.warned, authored.earlier], [0, [], [1]]);
  assert.deepEqual(certified(stateDb), []);
  const resolved = run(three, state, { cwd, base, head: fixed }, env);
  assert.deepEqual([resolved.rc, resolved.warned, resolved.earlier], [0, [], [2]]);
  assert.deepEqual(
    resolved.ledger.map((row) => [row.event, row.run_id, row.head, row.resolves ?? []]),
    [
      ["review-round", "r1", head, []],
      ["select", "r2", undefined, []],
      ["review-round", "r2", fixed, ["r1"]],
      ["review-round", "r3", fixed, ["r1"]],
    ],
  );
  assert.deepEqual(
    certified(stateDb),
    paths.map((path) => [keys.repo, ref, path, `${fixed}?`]),
  );
});

void test("a recorded run ID never certifies again, though its amend writes a row with the earlier range (r1 F1)", () => {
  const { cwd, base, head, keys } = pr("e2e-repeat");
  const range = { cwd, base, head };
  // A plain local ref: the amend keeps the first row's identity, which TS writes only for such a ref.
  const ref = "topic-a";
  const r2 = ["--ref", ref, "--run-id", "r2", "--result", "clean", "--resolves", "r1"];
  // Only the first round and r2 name a range; the rest name none.
  const parsed = namespaces(cwd, [
    clean(ref, ...ranged(base, head)),
    [...clean(ref), "--resolves", "older"],
    clean("topic-b"),
    clean(ref),
    [...r2, ...ranged(base, head)],
    [...r2, "--resolves", "r0"],
  ]);
  const [first, amend, other, elsewhere, second, chained] = parsed.map((ns): Row => ({
    ...ns,
    ledger: parsed[0]?.ledger,
  })) as [Row, Row, Row, Row, Row, Row];
  const state = stateOf(keys.repo, ref);
  assert.equal(run(first, state, range).rc, 0);
  // A repeat of r1 without a range amends r1's row, range included, and certifies nothing.
  const stateDb = v4("e2e-repeat.sqlite");
  const env = { AO_DAEMON_STATE_STORE: stateDb };
  const amended = run(amend, state, range, env);
  assert.deepEqual([amended.rc, amended.warned, certified(stateDb)], [0, [], []]);
  const last = amended.ledger.at(-1);
  assert.deepEqual(
    [amended.ledger.length, last?.run_id, last?.base, last?.head, last?.resolves_added],
    [2, "r1", base, head, ["older"]],
  );
  // r1 on another ref or repo is a new round there, with no range of its own.
  const noRange = [`${NOTICE} (the round has no range)`];
  for (const [ns, at] of [
    [other, stateOf(keys.repo, "topic-b")],
    [elsewhere, stateOf("github.com/o/elsewhere", ref)],
  ] as const) {
    const got = run(ns, at, range, env);
    assert.deepEqual([got.rc, got.warned, certified(stateDb)], [0, noRange, []]);
  }
  // A new run that resolves r1 certifies its range; amending it with another resolution does not.
  assert.deepEqual(run(second, state, range, env).warned, []);
  const sealed = paths.map((path) => [keys.repo, ref, path, `${head}?`]);
  assert.deepEqual(certified(stateDb), sealed);
  const fresh = v4("e2e-repeat-chain.sqlite");
  const chain = run(chained, state, range, { AO_DAEMON_STATE_STORE: fresh });
  assert.deepEqual([chain.rc, chain.warned, certified(fresh)], [0, [], []]);
  assert.deepEqual(chain.ledger.at(-1)?.resolves_added, ["r0"]);
});

void test("a store error whose text throws keeps the round, its row and stdout, and says why (r1 F3)", () => {
  const { cwd, base, head, keys } = pr("e2e-hostile");
  const range = { cwd, base, head };
  const state = stateOf(keys.repo, keys.rows[3]?.[0] ?? "");
  const flags = ranged(base, head);
  const [plain, hostile] = namespaces(cwd, [clean("12", ...flags), clean("12", ...flags)]) as [
    Row,
    Row,
  ];
  const without = run(plain, state, range);
  const stateDb = v4("e2e-hostile.sqlite");
  // node:sqlite's connections, reached through a store's own handle; only the state store's fail.
  const store = openStateStore(stateDb, { nowMs: 1 });
  type Connection = { exec: (sql: string) => void; location: () => string | null };
  const sqlite = Object.getPrototypeOf(store.db) as Connection;
  store.close();
  const thrown = Object.defineProperty(new Error(), "message", {
    get: () => {
      throw new Error("MARKER\n\u001b[31m");
    },
  });
  const { exec } = sqlite;
  sqlite.exec = function (this: Connection, sql: string) {
    if (this.location() === stateDb) throw thrown;
    exec.call(this, sql);
  };
  let got: Run;
  try {
    got = run(hostile, state, range, { AO_DAEMON_STATE_STORE: stateDb }, null);
  } finally {
    sqlite.exec = exec;
  }
  const cause = "the state store cannot be opened";
  assert.deepEqual(got.warned, [`${NOTICE} (${cause}); action: ${LINEAGE_ACTIONS.unreadable}`]);
  assert.deepEqual([got.rc, got.ledger, got.out], [0, without.ledger, without.out]);
  assert.deepEqual(certified(stateDb), []);
});
