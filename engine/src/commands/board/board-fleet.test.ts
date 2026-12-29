import { strict as assert } from "node:assert";
import { test } from "node:test";
import { formatFleetDigest, type Lane } from "./board-fleet.ts";
const item = (id: string) => ({ id, kind: "blocked" as const, action: "orch board --full", revision: "1" });
test("healthy lanes and delta", () => {
  const lanes: Lane[] = Array.from({ length: 25 }, (_, i) => ({ id: `healthy-${i}`, exceptions: [] }));
  lanes.push({ id: "exceptions", exceptions: [item("a"), item("b"), item("c")] });
  const first = formatFleetDigest(lanes, "scope", new Map());
  assert.ok(Buffer.byteLength(first.text) < 1024);
  assert.ok(first.text.trimEnd().split("\n").length <= 25);
  assert.doesNotMatch(first.text, /healthy-\d/);
  assert.equal((first.text.match(/action:/g) ?? []).length, 3);
  const store = new Map([[first.cursor, first.state]]);
  assert.doesNotMatch(formatFleetDigest(lanes, "scope", store, first.cursor).text, /exceptions|healthy:/);
  lanes[25] = { id: "exceptions", exceptions: [item("a"), { ...item("b"), revision: "2" }, item("c")] };
  assert.match(formatFleetDigest(lanes, "scope", store, first.cursor).text, /exceptions\/b/);
});
test("invalid cursor and overflow", () => {
  const lanes = [{ id: "lane", exceptions: Array.from({ length: 100 }, (_, i) => item(String(i))) }];
  const result = formatFleetDigest(lanes, "scope", new Map(), "invalid");
  assert.match(result.text, /warning:.*action:/);
  assert.match(result.text, /more exception\(s\).*action:/);
  assert.ok(Buffer.byteLength(result.text) < 1024);
  assert.ok(result.text.trimEnd().split("\n").length <= 25);
});

test("cursor snapshots survive reload and reject corruption", async () => {
  const { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { loadFleetCursor, saveFleetCursor } = await import("./board-fleet-store.ts");
  const directory = mkdtempSync(join(tmpdir(), "fleet-test-"));
  try {
    const first = formatFleetDigest([{ id: "a", exceptions: [item("b")] }], "scope", new Map());
    saveFleetCursor(directory, first.cursor, first.state);
    const path = join(directory, first.cursor + ".json");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(readFileSync(path, "utf8").length > 0);
    assert.deepEqual(loadFleetCursor(directory, first.cursor, "scope"), first.state);
    assert.throws(() => loadFleetCursor(directory, first.cursor, "other"), /action:/);
    writeFileSync(path, "bad");
    assert.throws(() => loadFleetCursor(directory, first.cursor, "scope"), /action:/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("adapter projects plans, alerts and stored cursor", async () => {
  const { mkdtempSync, rmSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { storedFleetDigest } = await import("./board-fleet-store.ts");
  const { classifyFleetLane } = await import("./board-fleet.ts");
  type Plan = import("./board-plans.ts").Plan;
  type Row = import("./board-plans.ts").Row;
  const row = (overrides: Partial<Row>): Row => ({
    id: "x", item: "item", state: "running", ref: "", decision: null, after: [], updated: "", needs: false, problem: "", group: "in-progress", readiness: "active", blockers: [], threads: ["worker"], decisions: "", asked: "", rejected: "", decisionsCol: false, askedCol: false, harnesses: {}, ...overrides,
  });
  const plan = (slug: string, rows: Row[]): Plan => ({ slug, span: true, closed: false, rows, owner: null, hasRepo: false, repo: null, reportsTo: null, mtime: 0, holds: [], paused: false, held: new Set() });
  const lanes = Array.from({ length: 25 }, (_, i) => plan(`healthy-${i}`, [row({})]));
  const exceptionPlan = plan("issues", [row({ id: "a", needs: true }), row({ id: "b", state: "ejected" }), row({ id: "c" })]);
  lanes.push(exceptionPlan);
  const alerts = [{ plan: "issues", item: "c", classification: "quota" }];
  assert.deepEqual(classifyFleetLane(exceptionPlan, alerts).exceptions.map((x) => x.kind), ["needs-owner", "pr-ejected", "quota-held"]);
  for (const classification of ["stalled", "failed", "interrupted", "cancelled", "finished-unreported", "no-thread", "not open"]) {
    assert.equal(classifyFleetLane(plan("p", [row({})]), [{plan: "p", item: "x", classification}]).exceptions[0]?.kind, "blocked");
  }
  const choices = ["quota", "ejected", "failed"].map((classification) => ({plan: "p", item: "x", classification}));
  assert.deepEqual(classifyFleetLane(plan("p", [row({})]), choices), classifyFleetLane(plan("p", [row({})]), [...choices].reverse()));
  const directory = mkdtempSync(join(tmpdir(), "fleet-adapter-"));
  try {
    const first = storedFleetDigest(lanes, alerts, "scope", directory);
    assert.ok(Buffer.byteLength(first.text) < 1024);
    assert.ok(first.text.trimEnd().split("\n").length <= 25);
    assert.doesNotMatch(first.text, /healthy-\d/);
    assert.equal((first.text.match(/action:/g) ?? []).length, 3);
    assert.equal(statSync(join(directory, first.cursor + ".json")).mode & 0o777, 0o600);
    assert.doesNotMatch(storedFleetDigest(lanes, alerts, "scope", directory, first.cursor).text, /issues\//);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});


test("oversized exception does not hide a later small exception", () => {
  const result = formatFleetDigest([{ id: "lane", exceptions: [{...item("a"), action: "x".repeat(2000)}, item("b")] }], "scope", new Map());
  assert.match(result.text, /lane\/b/);
  assert.equal(result.state.seen.length, 1);
  assert.ok(Buffer.byteLength(result.text) < 1024);
});

test("cursor loader rejects symlinks and oversized files", async () => {
  const { mkdtempSync, rmSync, symlinkSync, writeFileSync, unlinkSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { loadFleetCursor } = await import("./board-fleet-store.ts");
  const dir = mkdtempSync(join(tmpdir(), "fleet-safety-"));
  const token = "f1-" + "a".repeat(64);
  const path = join(dir, token + ".json");
  try {
    symlinkSync(join(dir, "target"), path);
    assert.throws(() => loadFleetCursor(dir, token, "scope"), /action:/);
    unlinkSync(path);
    writeFileSync(path, Buffer.alloc(1024 * 1024 + 1));
    assert.throws(() => loadFleetCursor(dir, token, "scope"), /action:/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
