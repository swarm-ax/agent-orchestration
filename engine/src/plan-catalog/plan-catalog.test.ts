import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";

import {
  addThread,
  buildHandoffCapsule,
  computeGraphDepth,
  emptyItem,
  evaluateContextKnee,
  liveThreads,
  mergePlanState,
  nextClock,
  normalizeRelativePath,
  PlanCatalog,
  planCompaction,
  removeThread,
} from "./entry.ts";
import type { Clock, PlanItem, PlanState, ProjectionStatus } from "./entry.ts";

const clock = nextClock("actor-a", 20);
function item(values: Record<string, string> = {}, stamp: Clock = clock): PlanItem {
  return {
    ...emptyItem(),
    fields: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value, clock: stamp }]),
    ),
  };
}

void test("field joins are commutative, associative and idempotent across independent edits", () => {
  const tied = nextClock("actor-b", clock.tsMs);
  const a: PlanState = {
    Z: {
      ...item({ state: "pending", item: "title" }),
      customColumns: { Runbook: { value: "  link \\| label ", clock } },
      rejectedDecisions: ["one"],
    },
  };
  const b: PlanState = { Z: { ...item({ state: "blocked" }, tied), rejectedDecisions: ["two"] } };
  const c = {
    Z: item({ note: "concurrent", state: "done" }, nextClock("actor-a", 10, tied)),
  };
  assert.deepEqual(mergePlanState(a, b), mergePlanState(b, a));
  assert.deepEqual(
    mergePlanState(mergePlanState(a, b), c),
    mergePlanState(a, mergePlanState(b, c)),
  );
  assert.deepEqual(mergePlanState(a, a), a);
  const ab = mergePlanState(a, b).Z;
  assert.ok(ab);
  assert.ok(ab.customColumns.Runbook);
  assert.equal(ab.fields.state?.value, "blocked");
  assert.equal(ab.fields.item?.value, "title");
  assert.equal(ab.customColumns.Runbook.value, "  link \\| label ");
  assert.deepEqual(ab.rejectedDecisions, ["one", "two"]);
  assert.equal(
    mergePlanState({ Z: item({ state: "a" }) }, { Z: item({ state: "b" }) }).Z?.fields.state?.value,
    "b",
  );
  assert.equal(c.Z.fields.state?.clock.counter, 1);
  assert.equal(c.Z.fields.state.clock.tsMs, 20);
  assert.throws(() => nextClock("actor", -1), RangeError);
});

void test("observed removals prune harnesses while retaining concurrent thread adds", () => {
  const old = addThread(emptyItem(), "thread-a", "harness-a", clock);
  const removed = removeThread(old, "thread-a");
  const concurrent = addThread(old, "thread-a", "harness-b", nextClock("actor-b", 20));
  const joined = mergePlanState({ X: removed }, { X: concurrent });
  assert.deepEqual(
    liveThreads(mergePlanState({ X: removed }, { X: old }).X ?? emptyItem()),
    new Map(),
  );
  assert.deepEqual(liveThreads(joined.X ?? emptyItem()), new Map([["thread-a", "harness-b"]]));
  assert.deepEqual(liveThreads(removeThread(joined.X ?? emptyItem(), "thread-a")), new Map());
});

void test("dependency depth supports 5,000 nodes, detects cycles and retains ready order", () => {
  const chain: PlanState = Object.fromEntries(
    Array.from({ length: 5000 }, (_, index) => [
      `n${index}`,
      item(index === 0 ? {} : { after: `n${index - 1}` }),
    ]),
  );
  assert.equal(computeGraphDepth(chain).depth.get("n4999"), 4999);
  chain.n0 = item({ after: "n4999" });
  assert.equal(computeGraphDepth(chain).hasCycle, true);
  const state = {
    Z: item({ state: "ready" }),
    A: item({ state: "pending", after: "D" }),
    B: item({ state: "pending", after: "missing" }),
    C: item({ state: "pending", needsOwner: "yes: approve" }),
    D: item({ state: "done" }),
    E: item({ state: "pending", after: "F" }),
    F: item({ state: "done", after: "G" }),
    G: item({ state: "done", after: "F" }),
  };
  assert.deepEqual(computeGraphDepth(state).ready, ["Z", "A"]);
  assert.deepEqual(computeGraphDepth(state, ["A", "Z"]).ready, ["A", "Z"]);
  assert.equal(normalizeRelativePath("././.hidden"), ".hidden");
  assert.equal(normalizeRelativePath("../.hidden"), "../.hidden");
});

const start = "<!-- orch:items:start -->";
const end = "<!-- orch:items:end -->";
const unblocked = '<!-- orch:unblocked {"Z":"2025-10-09T10:00:00Z"} -->';
const z = "| Z | older | pending | no |  \\| opaque   |";
const a = "| A | second | pending | no | keep |";
const header = "| ID | Item | State | Needs owner | Runbook |";
const separator = "| --- | --- | --- | --- | :--- |";
const plan = [
  "# Example",
  "",
  "## Current state",
  unblocked,
  start,
  header,
  separator,
  z,
  a,
  end,
  "## History",
  "prose",
  "",
].join("\n");

function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, db: join(root, "catalog.sqlite"), file: join(root, ".example.md") };
}

function assertDeferred(result: ProjectionStatus, reason: string): void {
  assert.equal(result.status, "deferred");
  assert.ok(result.reason.includes(reason), result.reason);
}

void test("WAL scanner caches unchanged plans and non-plans across reopen", (t) => {
  const { root, db, file } = temporary(t);
  const other = join(root, "artifact.md");
  const reads: string[] = [];
  const readBytes = (path: string) => {
    reads.push(path);
    return readFileSync(path);
  };
  writeFileSync(file, plan);
  writeFileSync(other, "# Artifact");
  const catalog = new PlanCatalog(root, db, { readBytes });
  try {
    assert.deepEqual(
      new Map(catalog.scan().map(({ name, kind }) => [name, kind])),
      new Map([
        [".example.md", "plan"],
        ["artifact.md", "other"],
      ]),
    );
    assert.deepEqual([...reads].sort(), [file, other].sort());
    assert.equal(catalog.scan().length, 2);
    assert.equal(reads.length, 2);
    const reader = new DatabaseSync(db, { readOnly: true });
    try {
      assert.equal(reader.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    } finally {
      reader.close();
    }
  } finally {
    catalog.close();
  }
  const second = new PlanCatalog(root, db, { readBytes });
  t.after(() => second.close());
  second.scan();
  assert.equal(reads.length, 2);
  writeFileSync(other, "# Artifact changed");
  second.scan();
  assert.deepEqual(reads.slice(2), [other]);
  rmSync(other);
  assert.deepEqual(
    second.scan().map(({ name }) => name),
    [".example.md"],
  );
});

void test("strict plan boundaries and duplicate IDs reject migration before storing authoritative state", (t) => {
  const { root, db, file } = temporary(t);
  const catalog = new PlanCatalog(root, db);
  t.after(() => catalog.close());
  for (const invalid of [
    plan.replace(a, z),
    plan.replace(start, start + "\nStray prose"),
    plan.replace(end, "\n" + end),
    plan.replace(end, "Stray prose\n" + end),
    plan.replace(start + "\n", "").replace("## Current state", start + "\n## Current state"),
    plan.replace(z, "| Z | older |"),
    plan.replace(end, end + "\n" + end),
  ]) {
    writeFileSync(file, invalid);
    assertDeferred(
      catalog.update(".example.md", { Z: item({ state: "done" }) }),
      "Invalid Items table",
    );
    assert.equal(catalog.state(".example.md"), undefined);
    assert.equal(readFileSync(file, "utf8"), invalid);
  }
});

void test("migration and projection retain Markdown row order, opaque cells, timestamps and surrounding prose", (t) => {
  const { root, db, file } = temporary(t);
  writeFileSync(file, plan.replace(start + "\n", "").replace(end + "\n", ""));
  const catalog = new PlanCatalog(root, db);
  t.after(() => catalog.close());
  assert.equal(catalog.sync("./.example.md").status, "synced");
  assert.deepEqual(catalog.graph(".example.md")?.ready, ["Z", "A"]);
  const patch = addThread(
    item({ item: "after | before", note: "line with \\ and |" }),
    "thread-a",
    "shell",
    clock,
  );
  assert.equal(catalog.update(".example.md", { Z: patch }).status, "synced");
  const markdown = readFileSync(file, "utf8");
  assert.ok(markdown.includes(unblocked));
  assert.ok(markdown.includes("  \\| opaque   |"));
  assert.ok(markdown.includes("after \\| before"));
  assert.ok(markdown.includes('{"thread-a":"shell"}'));
  assert.ok(markdown.endsWith("## History\nprose\n"));
  assert.deepEqual(catalog.graph(".example.md")?.ready, ["Z", "A"]);
  const current = catalog.state(".example.md")?.Z ?? emptyItem();
  assert.equal(
    catalog.update(".example.md", { Z: removeThread(current, "thread-a") }).status,
    "synced",
  );
  assert.ok(!readFileSync(file, "utf8").includes("thread-a"));
});

void test("a commit keeps earlier deltas for cells it imports or only adds empty", (t) => {
  const { root, db, file } = temporary(t);
  const narrow =
    "| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n";
  const rows = "| a | First | pending |  | no |\n| b | Second | pending |  | no |\n";
  const five = ["# Example", "", "## Current state", start, narrow + rows + end, ""].join("\n");
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  writeFileSync(file, five);
  const catalog = new PlanCatalog(root, db);
  t.after(() => catalog.close());
  const first = nextClock("ts-writer", Date.now() - 50);
  const running = five.replace("| a | First | pending |", "| a | First | running |");
  assert.equal(catalog.commit(".example.md", sha(five), running).status, "synced");
  assert.equal(
    catalog.update(".example.md", { b: item({ state: "blocked" }, first) }).status,
    "synced",
  );
  const imported = readFileSync(file, "utf8");
  assert.ok(imported.includes("| b | Second | blocked |"), imported);
  const second = nextClock("ts-writer", Date.now() - 50);
  const wide = imported
    .replace("| Needs owner |", "| Needs owner | Note |")
    .replace("| --- |\n", "| --- | --- |\n")
    .replace("| a | First | running |  | no |", "| a | First | running |  | no | py-a |")
    .replace("| b | Second | blocked |  | no |", "| b | Second | blocked |  | no |  |");
  assert.equal(catalog.commit(".example.md", sha(imported), wide).status, "synced");
  const delta = { a: item({ note: "ts-a" }, second), b: item({ note: "ts-b" }, second) };
  assert.equal(catalog.update(".example.md", delta).status, "synced");
  const merged = readFileSync(file, "utf8");
  assert.ok(merged.includes("| a | First | running |  | no | py-a |"), merged);
  assert.ok(merged.includes("| b | Second | blocked |  | no | ts-b |"), merged);
});

void test("exact CRLF digest recovers a replace that finished before the SQLite digest commit", (t) => {
  const { root, db, file } = temporary(t);
  writeFileSync(file, plan.replaceAll("\n", "\r\n"));
  const crash = new PlanCatalog(root, db, {
    afterReplace() {
      throw new Error("simulated crash");
    },
  });
  try {
    assertDeferred(crash.update(".example.md", { Z: item({ state: "done" }) }), "simulated crash");
  } finally {
    crash.close();
  }
  const written = readFileSync(file, "utf8");
  assert.ok(written.includes("| done |"));
  const block = written.slice(written.indexOf(start), written.indexOf(end) + end.length + 2);
  const expected = createHash("sha256").update(Buffer.from(block)).digest("hex");
  const reopened = new PlanCatalog(root, db);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.sync(".example.md"), { status: "synced", digest: expected });
  assert.equal(readFileSync(file, "utf8"), written);
});

void test("recovery recognizes its exact block after a subsequent prose edit", (t) => {
  const { root, db, file } = temporary(t);
  writeFileSync(file, plan);
  const catalog = new PlanCatalog(root, db, {
    afterReplace() {
      const written = readFileSync(file, "utf8");
      writeFileSync(file, written.replace("prose", "new history"));
      throw new Error("interrupted");
    },
  });
  t.after(() => catalog.close());
  assertDeferred(catalog.update(".example.md", { Z: item({ state: "done" }) }), "interrupted");
  assert.equal(catalog.sync(".example.md").status, "synced");
  assert.ok(readFileSync(file, "utf8").endsWith("## History\nnew history\n"));
});

void test("concurrent prose edits defer projection and sync retries without losing stored edits", (t) => {
  const { root, db, file } = temporary(t);
  writeFileSync(file, plan);
  let reads = 0;
  let interfere = false;
  const catalog = new PlanCatalog(root, db, {
    readBytes(path) {
      reads += 1;
      if (interfere && reads === 3)
        writeFileSync(path, plan.replace("prose", "human edit outside markers"));
      return readFileSync(path);
    },
  });
  t.after(() => catalog.close());
  assert.equal(catalog.sync(".example.md").status, "synced");
  reads = 0;
  interfere = true;
  assertDeferred(catalog.update(".example.md", { Z: item({ state: "done" }) }), "changed");
  assert.equal(catalog.state(".example.md")?.Z?.fields.state?.value, "done");
  assert.ok(readFileSync(file, "utf8").includes("| pending |"));
  assert.equal(catalog.sync(".example.md").status, "synced");
  const markdown = readFileSync(file, "utf8");
  assert.ok(markdown.includes("| done |"));
  assert.ok(markdown.includes("human edit outside markers"));
  writeFileSync(file, markdown.replace("| done |", "| blocked |"));
  assertDeferred(catalog.sync(".example.md"), "diverged");
});

void test("Markdown rollback detects CLI-style metadata edits and manual inside-marker edits", (t) => {
  const { root, db, file } = temporary(t);
  writeFileSync(file, plan);
  const catalog = new PlanCatalog(root, db);
  t.after(() => catalog.close());
  assert.equal(catalog.sync(".example.md").status, "synced");
  assertDeferred(catalog.enterMarkdownRollback(".example.md"), "rollback is active");
  assertDeferred(
    catalog.update(".example.md", { Z: item({ state: "done" }) }),
    "rollback is active",
  );
  for (const changed of [
    plan.replace(unblocked, "<!-- orch:closed 2025-10-09T10:00:00Z -->"),
    plan.replace("| older |", "| manual |"),
  ]) {
    writeFileSync(file, changed);
    assertDeferred(catalog.resumeStructured(".example.md"), "changed during rollback");
    assert.equal(readFileSync(file, "utf8"), changed);
  }
  writeFileSync(file, plan);
  assert.equal(catalog.resumeStructured(".example.md").status, "synced");
  assert.equal(catalog.state(".example.md")?.Z?.fields.state?.value, "pending");
});

void test("compaction retains the active dependency closure and emits deterministic cold NDJSON", () => {
  const state = {
    active: item({ state: "pending", after: "kept" }),
    kept: item({ state: "hecho", after: "transitive" }),
    transitive: item({ state: "finished" }),
    archived: item({ state: "done" }),
  };
  const compaction = planCompaction(state);
  assert.deepEqual(Object.keys(compaction.hot), ["active", "kept", "transitive"]);
  assert.equal(compaction.archiveCount, 1);
  assert.equal(
    compaction.archiveJsonl,
    JSON.stringify({ id: "archived", item: state.archived }) + "\n",
  );
  assert.equal(planCompaction(state, (status) => status === "archived").archiveCount, 0);
});

void test("handoff capsule prioritizes actionable rows, bounds UTF-8, and evaluates the absolute token knee", () => {
  const state: PlanState = {
    ordinary: item({ state: "pending", item: "🧪".repeat(500) }),
    blocker: item({ state: "blocked", item: "Require decision" }),
    active: item({ state: "in progress", item: "Working" }),
    last: item({ state: "done" }),
  };
  const capsule = buildHandoffCapsule(state, { archiveCount: 44 });
  assert.ok(Buffer.byteLength(capsule) <= 1536);
  assert.ok(capsule.indexOf("blocker") < capsule.indexOf("active"));
  assert.ok(capsule.indexOf("active") < capsule.indexOf("ordinary"));
  assert.ok(capsule.endsWith("Remaining: 1; archived: 44"));
  assert.ok(!capsule.includes("�"));
  assert.equal(buildHandoffCapsule(state, { archiveCount: 44 }), capsule);
  assert.throws(() => buildHandoffCapsule(state, { maxBytes: 1 }), RangeError);
  assert.equal(evaluateContextKnee(179_999).adviseHandoff, false);
  assert.equal(evaluateContextKnee(180_000).adviseHandoff, true);
  assert.equal(evaluateContextKnee(200, 200).adviseHandoff, true);
  for (const invalid of [-1, 1.1, Infinity, NaN])
    assert.throws(() => evaluateContextKnee(invalid), RangeError);
});
