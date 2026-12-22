// Admission as a property (B3A-03, #1481): no lineage decision of a PR depends on a PR first
// recorded after it. The B3A-03 twin pins the reported history; the seeded differential test
// replays random histories on the full store and on one twin per PR that omits every PR
// first recorded after it, and requires every start, closing and stored row to agree.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  lineageAccess,
  listRecentPrLineage,
  openStateStore,
  recordInferredLineage,
  resolveLineageStart,
  type StateStore,
} from "./entry.ts";

const REPOS = ["owner/repo", "other/repo", "third/repo"] as const;
const PRS = ["pr:1", "pr:2", "pr:3", "pr:4"] as const;
const LOCS = [100, 100, 100, 65, 50, 40] as const;
const SEQUENCES = 2000;

type Op = {
  readonly repo: string;
  readonly prRef: string;
  readonly files: readonly string[];
  readonly prodLoc: number;
  readonly issues: readonly string[];
  readonly head: string;
  readonly nowMs: number;
};

function openTemp(t: TestContext): StateStore {
  const root = mkdtempSync(join(tmpdir(), "lineage-admission-test-"));
  const store = openStateStore(join(root, "state.sqlite"), { nowMs: 100 });
  t.after(() => {
    try {
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  return store;
}

function apply(store: StateStore, op: Op) {
  const input = {
    repo: op.repo,
    prRef: op.prRef,
    prodFiles: [...op.files],
    prodLoc: op.prodLoc,
    linkedIssues: [...op.issues],
  };
  const start = resolveLineageStart(lineageAccess(store, {}), input);
  const closed = recordInferredLineage(store, {
    ...input,
    closedHeadSha: op.head,
    nowMs: op.nowMs,
  });
  return { start, closed };
}

const files = (names: string): string[] => names.split("").map((name) => `${name}.ts`);

/** B3A-03: B descends from P and opens epoch 1; C and D then re-close into A's key. */
function reclosedAfterDescendant(store: StateStore, withDescendant: boolean) {
  let n = 0;
  const close = (prRef: string, names: string, prodLoc: number) => {
    n += 1;
    const op = { repo: REPOS[0], prRef, files: files(names), prodLoc, issues: [], nowMs: 100 * n };
    return apply(store, { ...op, head: n.toString(16).padStart(40, "0") });
  };
  close("pr:A", "abc", 100);
  close("pr:D", "xyz", 100);
  close("pr:C", "abc", 100);
  close("pr:P", "abc", 100);
  if (withDescendant) close("pr:B", "abc", 50);
  const c = close("pr:C", "abc", 50);
  const d = close("pr:D", "abc", 65);
  const p = close("pr:P", "abc", 40);
  const pStart = p.start.status === "lineage" ? p.start : undefined;
  return {
    c: [c.closed.inference?.epoch, c.closed.entry.epoch],
    d: [d.closed.entry.depth, d.closed.entry.epoch],
    start: [pStart?.parent?.prRef, pStart?.depth, pStart?.version, pStart?.scopeRatchet],
    close: [p.closed.inference?.parent?.prRef, p.closed.entry.depth, p.closed.entry.epoch],
  };
}

void test("B3A-03: a descendant never raises an older PR's stored epoch or its successor's start", (t) => {
  const twin = reclosedAfterDescendant(openTemp(t), false);
  assert.deepEqual(twin, {
    c: [1, 1],
    d: [0, 1],
    start: ["pr:D", 0, 1, false],
    close: ["pr:D", 0, 2],
  });
  assert.deepEqual(reclosedAfterDescendant(openTemp(t), true), twin);
});

void test("A9: the writer's epoch counts the PR's own row in its repo, not a namesake's", (t) => {
  const store = openTemp(t);
  let n = 0;
  const close = (repo: string, prRef: string, prodLoc: number) => {
    n += 1;
    const op = { repo, prRef, files: files("abc"), prodLoc, issues: [], nowMs: 100 * n };
    const { entry } = apply(store, { ...op, head: n.toString(16).padStart(40, "0") }).closed;
    return [entry.depth, entry.epoch];
  };
  // The same number, recorded first in another repo, is not the PR's own row.
  close(REPOS[1], "pr:Y", 100);
  close(REPOS[0], "pr:R", 100);
  assert.deepEqual(close(REPOS[0], "pr:Y", 50), [0, 1]);
  assert.deepEqual(close(REPOS[0], "pr:Y", 100), [1, 1]);
  // Y resets again: its own stored epoch 1 is the lineage's highest, so it moves to epoch 2.
  assert.deepEqual(close(REPOS[0], "pr:Y", 50), [0, 2]);
});

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** Up to 7 closings over 3 repos (mostly the first): new heads, replays, files, LOC, issues. */
function generate(random: () => number, sequence: number): Op[] {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const heads = new Map<string, string>();
  const ops: Op[] = [];
  const length = random() < 0.7 ? 7 : 1 + Math.floor(random() * 6);
  for (let index = 0; index < length; index++) {
    const repo = random() < 0.85 ? REPOS[0] : pick(REPOS.slice(1));
    const prRef = pick(PRS);
    const chosen = "abc".split("").filter(() => random() < 0.75);
    const names = chosen.length === 0 ? [pick(["a", "b", "c"])] : chosen;
    const last = heads.get(`${repo} ${prRef}`);
    const fresh = (sequence * 8 + index + 1).toString(16).padStart(40, "0");
    const head = last !== undefined && random() < 0.15 ? last : fresh;
    heads.set(`${repo} ${prRef}`, head);
    ops.push({
      repo,
      prRef,
      files: names.map((name) => `${name}.ts`),
      prodLoc: pick(LOCS),
      issues: random() < 0.2 ? ["#1"] : [],
      head,
      nowMs: 100 * (index + 1),
    });
  }
  return ops;
}

type Observed = { readonly decision: string; readonly rows: ReadonlyMap<string, string> };

/**
 * Runs `ops[i]` for every kept i on an emptied store (rowids restart at 1); every decision and
 * stored row is serialized with each key named by the op index that allocated it.
 */
function replay(store: StateStore, ops: readonly Op[], kept: (index: number) => boolean) {
  store.db.exec("DELETE FROM pr_lineage");
  const names = new Map<string, string>();
  const canon = (value: unknown): string =>
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "string" ? (names.get(item) ?? item) : item,
    );
  const observed = new Map<number, Observed>();
  ops.forEach((op, index) => {
    if (!kept(index)) return;
    const { start, closed } = apply(store, op);
    if (closed.inference !== undefined && closed.inference.parent === undefined)
      names.set(closed.entry.lineageId, `key@${String(index)}`);
    const rows = new Map<string, string>();
    for (const repo of REPOS)
      for (const row of listRecentPrLineage(store, repo, 0))
        rows.set(`${repo} ${row.prRef}`, canon(row));
    observed.set(index, { decision: canon({ start, closed }), rows });
  });
  return observed;
}

void test(`B3A-03 class: ${String(SEQUENCES)} seeded histories decide as if later PRs did not exist`, (t) => {
  const store = openTemp(t);
  const random = seeded(0x617b3a03);
  const counts = { twins: 0, decisions: 0, rows: 0, exposed: 0 };
  for (let sequence = 0; sequence < SEQUENCES; sequence++) {
    const ops = generate(random, sequence);
    const firstClose = new Map<string, number>();
    ops.forEach((op, index) => {
      if (!firstClose.has(`${op.repo} ${op.prRef}`))
        firstClose.set(`${op.repo} ${op.prRef}`, index);
    });
    const registered = (index: number): number =>
      firstClose.get(`${ops[index]?.repo ?? ""} ${ops[index]?.prRef ?? ""}`) ?? -1;
    // In the full store, op `index` already sees a same-repo PR first recorded after `until`.
    const exposed = (until: number, index: number): boolean =>
      [...firstClose.values()].some(
        (at) => at > until && at < index && ops[at]?.repo === ops[index]?.repo,
      );
    const full = replay(store, ops, () => true);
    // The last PR recorded has no later PR, so its twin is the full history.
    for (const until of [...firstClose.values()].sort((a, b) => a - b).slice(0, -1)) {
      counts.twins += 1;
      const twin = replay(store, ops, (index) => registered(index) <= until);
      for (const [index, seen] of twin) {
        const context = { sequence, until, index, ops };
        const expected = full.get(index);
        assert.deepEqual(
          { ...context, decision: seen.decision },
          { ...context, decision: expected?.decision },
        );
        for (const [pr, row] of seen.rows)
          assert.deepEqual(
            { ...context, pr, row },
            { ...context, pr, row: expected?.rows.get(pr) },
          );
        counts.decisions += 1;
        counts.rows += seen.rows.size;
        if (exposed(until, index)) counts.exposed += 1;
      }
    }
  }
  t.diagnostic(`property: ${String(SEQUENCES)} sequences, ${JSON.stringify(counts)}`);
  assert.equal(counts.exposed >= 3000, true);
});
