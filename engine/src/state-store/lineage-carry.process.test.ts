import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import {
  collapseCertifiedBlobs,
  lineageAccess,
  listRecentPrLineage,
  openStateStore,
  recordInferredLineage,
  resolveLineageStart,
} from "./entry.ts";

const entry = new URL("./entry.ts", import.meta.url).href;
const PROCESSES = 4;
const PER_PROCESS = 5;
const REPO = "owner/repo";
const FILES = ["pkg/a.ts", "pkg/b.ts", "pkg/target.ts"];
const oid = (ch: string): string => ch.repeat(40);

const worker = `
import { createInterface } from "node:readline";
const lineage = await import(${JSON.stringify(entry)});
const store = lineage.openStateStore(process.env.DB);
const id = Number(process.env.ID);
const files = ${JSON.stringify(FILES)};
console.log("ready");
for await (const _ of createInterface({ input: process.stdin })) break;
if (process.env.HANG !== "1") lineage.recordInferredLineage(store, {
  repo: ${JSON.stringify(REPO)}, prRef: "pr:root", prodFiles: files, prodLoc: 100,
  linkedIssues: [], closedHeadSha: "f".repeat(40), nowMs: 5000 + id,
});
const depths = [];
for (let i = 0; i < ${PER_PROCESS}; i++) {
  const prRef = "pr:" + id + "-" + i;
  lineage.recordCertifiedBlob(store, {
    repo: ${JSON.stringify(REPO)}, prRef, path: "pkg/" + prRef + ".ts", blobSha: "a".repeat(40),
    depsFingerprint: "d".repeat(64), verifiedHeadSha: String(id).repeat(40), createdAtMs: 2000,
  });
  const { entry } = lineage.recordInferredLineage(store, {
    repo: ${JSON.stringify(REPO)}, prRef, prodFiles: files, prodLoc: 100, linkedIssues: [],
    closedHeadSha: String(id).repeat(40), nowMs: 1000 + id * 100 + i,
  });
  depths.push(entry.depth);
}
console.log(JSON.stringify(depths));
if (process.env.HANG === "1") setInterval(() => undefined, 1000);
else process.exit(0);
`;

type Worker = {
  ready: Promise<void>;
  go: () => void;
  output: Promise<number[]>;
  kill: () => void;
  exited: Promise<number | null>;
};

/** Running workers: each test's cleanup kills and reaps them before it removes the store. */
const live = new Set<Worker>();

function runWorker(db: string, id: number, hang = false): Worker {
  const child = spawn(process.execPath, ["--input-type=module", "-e", worker], {
    env: { ...process.env, DB: db, ID: String(id), HANG: hang ? "1" : "0" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let stdout = "";
  let announce = (): void => undefined;
  let fail: (error: Error) => void = () => undefined;
  let deliver: (depths: number[]) => void = () => undefined;
  const ready = new Promise<void>((resolve, reject) => {
    announce = resolve;
    fail = reject;
  });
  const output = new Promise<number[]>((resolve) => (deliver = resolve));
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
    if (stdout.includes("ready\n")) announce();
    const lines = stdout.split("\n");
    if (lines.length > 2 && lines[1] !== "") deliver(JSON.parse(lines[1] ?? "[]") as number[]);
  });
  // A worker that dies before announcing or reporting fails the test instead of hanging it.
  const early = (why: string): void => {
    fail(new Error(`worker ${id} ${why} before ready`));
    deliver([]);
  };
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", (error) => {
      early(`failed (${error.message})`);
      resolve(null);
    });
    child.on("close", (code) => {
      early(`exited with ${code}`);
      resolve(code);
    });
  });
  const spawned = {
    ready,
    go: () => child.stdin.write("go\n"),
    output,
    kill: () => child.kill("SIGKILL"),
    exited,
  };
  live.add(spawned);
  void exited.then(() => live.delete(spawned));
  return spawned;
}

function tempDb(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "lineage-carry-process-"));
  // One hook, so a failed removal can never skip the kill: kill, reap, then remove.
  t.after(async () => {
    const running = [...live];
    for (const w of running) w.kill();
    await Promise.all(running.map((w) => w.exited));
    rmSync(root, { recursive: true, force: true });
  });
  return join(root, "state.sqlite");
}

void test(
  "a worker that exits before ready fails the barrier instead of hanging it",
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async (t) => {
    const db = tempDb(t);
    openStateStore(db).close();
    const workers = [runWorker(join(db, "missing", "state.sqlite"), 1), runWorker(db, 2)];
    await assert.rejects(Promise.all(workers.map((w) => w.ready)), {
      message: "worker 1 exited with 1 before ready",
    });
  },
);

void test("S14: concurrent writers seal every certification into its own closing", async (t) => {
  const db = tempDb(t);
  const parent = openStateStore(db);
  t.after(() => parent.close());
  const root = recordInferredLineage(parent, {
    repo: REPO,
    prRef: "pr:root",
    prodFiles: FILES,
    prodLoc: 100,
    linkedIssues: [],
    closedHeadSha: oid("f"),
    nowMs: 100,
  });
  const workers = Array.from({ length: PROCESSES }, (_, id) => runWorker(db, id + 1));
  await Promise.all(workers.map((w) => w.ready));
  for (const w of workers) w.go();
  const depths = (await Promise.all(workers.map((w) => w.output))).flat();
  assert.deepEqual(await Promise.all(workers.map((w) => w.exited)), [0, 0, 0, 0]);

  // Atomic infer + record under the writer lock: every follow-up sees all earlier ones.
  const total = PROCESSES * PER_PROCESS;
  assert.deepEqual(
    depths.toSorted((a, b) => a - b),
    Array.from({ length: total }, (_, i) => i + 1),
  );
  const rows = listRecentPrLineage(parent, REPO, 0);
  assert.equal(rows.length, total + 1);
  assert.deepEqual([...new Set(rows.map((row) => row.lineageId))], [root.entry.lineageId]);
  // Every process replayed the root closing first: the replays wrote nothing.
  assert.deepEqual(
    rows.find((row) => row.prRef === "pr:root"),
    root.entry,
  );
  // Each certification was sealed by its own PR's closing with the shared key and its head.
  const byRef = (a: unknown[], b: unknown[]) => (String(a[0]) < String(b[0]) ? -1 : 1);
  const seals = parent.db
    .prepare("SELECT pr_ref, verified_head_sha AS v FROM certified_blobs")
    .all()
    .map((row) => [row.pr_ref, row.v])
    .toSorted(byRef);
  const key = root.entry.lineageId;
  const expected = rows
    .filter((row) => row.prRef !== "pr:root")
    .map((row) => [row.prRef, row.closedHeadSha + key])
    .toSorted(byRef);
  assert.equal(seals.length, total);
  assert.deepEqual(seals, expected);
  const access = lineageAccess(parent, {});
  const next = resolveLineageStart(access, {
    repo: REPO,
    prRef: "pr:next",
    prodFiles: FILES,
    prodLoc: 100,
    linkedIssues: [],
  });
  const paths = expected.map(([prRef]) => `pkg/${String(prRef)}.ts`);
  const carried = collapseCertifiedBlobs(access, {
    repo: REPO,
    prRef: "pr:next",
    start: next,
    paths,
    observed: paths.map((path) => ({
      path,
      blobSha: "a".repeat(40),
      depsFingerprint: "d".repeat(64),
    })),
  });
  assert.deepEqual(carried.certified, paths);
});

void test("lineage and certified blobs committed before a SIGKILL replay from the WAL", async (t) => {
  const db = tempDb(t);
  openStateStore(db).close();
  const child = runWorker(db, 7, true);
  await child.ready;
  child.go();
  assert.deepEqual(await child.output, [0, 1, 2, 3, 4]);
  child.kill();
  assert.equal(await child.exited, null);

  const store = openStateStore(db);
  t.after(() => store.close());
  const access = lineageAccess(store, {});
  const start = resolveLineageStart(access, {
    repo: REPO,
    prRef: "pr:next",
    prodFiles: FILES,
    prodLoc: 100,
    linkedIssues: [],
  });
  assert.deepEqual(
    [start.status, start.depth, start.version, start.scopeRatchet],
    ["lineage", 5, 6, true],
  );
  const paths = Array.from({ length: PER_PROCESS }, (_, i) => `pkg/pr:7-${i}.ts`);
  const result = collapseCertifiedBlobs(access, {
    repo: REPO,
    prRef: "pr:next",
    start,
    paths,
    observed: paths.map((path) => ({
      path,
      blobSha: "a".repeat(40),
      depsFingerprint: "d".repeat(64),
    })),
  });
  assert.deepEqual(result.certified, paths);
});
