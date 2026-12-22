// The merged PR's lineage (cases.md D5): land-check records it through `recordInferredLineage`
// under the keys of the review round it accepted at the merged head. Recording is best-effort
// (CRA #1329 P1-1): any failure is a note and the merge stands; a replay of the head writes nothing.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { openStateStore } from "../../../state-store/entry.ts";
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

void test("a refused, broken or failing store is a note, never a throw (CRA #1329 P1-1)", (t) => {
  const path = storePath(t);
  const refused: LineageWriter = { ok: false, reason: "AO_NO_DAEMON=1", detail: "no store" };
  const off = ports(path, { writer: () => refused });
  assert.equal(
    mergedLineage(off.ports).record(CLOSING),
    `note: PR lineage not recorded (AO_NO_DAEMON=1: no store); ${TAIL}`,
  );
  assert.deepEqual(off.seen.metrics, []);
  const cases: [Partial<MergedLineagePorts>, string][] = [
    [{ writer: () => assert.fail("unreadable store") }, "unreadable store"],
    [{ metrics: () => undefined }, "a changed path that is not UTF-8"],
    [{ metrics: () => assert.fail("git failed") }, "git failed"],
    [{ nowMs: () => assert.fail("no clock") }, "no clock"],
  ];
  for (const [overrides, cause] of cases) {
    const run = ports(path, overrides);
    const note = mergedLineage(run.ports).record(CLOSING);
    assert.equal(note, `note: PR lineage not recorded (${cause}); ${TAIL}`);
    assert.equal(run.seen.closed, run.seen.opened, cause);
  }
  const short = ports(path);
  const note = mergedLineage(short.ports).record({ ...CLOSING, head: "abc" });
  const shortHead = "closedHeadSha must be a full lowercase hex object id";
  assert.ok(note?.includes(shortHead) === true, note);
  assert.deepEqual([short.seen.opened, short.seen.closed], [1, 1]);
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
