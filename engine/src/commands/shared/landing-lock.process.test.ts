import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { holdLockDb, tryLockDb } from "./lock-db.ts";

// The landing locks Python takes (`orch_landing_base.target_lock_path` and `queue_lock_path`) and the
// ledger's reviews lock (`reviews_lock_path`) are the SQLite lock files `holdLockDb` and `tryLockDb`
// take, so the engine's landing and review commands can share them once they are wired (#617 B6).
const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
const module = new URL("./lock-db.ts", import.meta.url).href;
const TARGET = "forge.example/team/example#7";
const RANGE = { target: TARGET, base_ref: "main", head: "a".repeat(40) };
const short = { timeout: 60, min: 1_000, max: 2_000 };
// Python's landing names each lock; `bounded_file_lock` takes it with `orch_ledger` as `core`.
const prelude = `import json, os, sys, time
sys.path.insert(0, ${JSON.stringify(scripts)})
import orch_ledger, orch_landing_base as base, orch_landing_queue_receipt as queue
from types import SimpleNamespace
ledger, receipt = sys.argv[1:3]
paths = [base.target_lock_path(ledger, ${JSON.stringify(TARGET)}),
         base.queue_lock_path(queue._attempt_path(SimpleNamespace(receipt=receipt), ${JSON.stringify(RANGE)})),
         base.reviews_lock_path(ledger)]
`;

function sandbox(t: TestContext): { dir: string; args: string[] } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "landing-lock-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "receipt.json"), "{}\n");
  return { dir, args: [join(dir, "ledger.jsonl"), join(dir, "receipt.json")] };
}

function python(code: string, args: string[]): string {
  const run = spawnSync("python3", ["-B", "-c", prelude + code, ...args], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const exited = (child: ChildProcess): Promise<unknown> =>
  new Promise((done) => child.once("exit", done));

/** A holder that prints `held` once it has the lock and keeps it until stdin closes or it dies. */
async function holder(command: string, args: string[]): Promise<ChildProcess> {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  const line = await new Promise<string>((done) =>
    child.stdout.once("data", (chunk) => done(String(chunk))),
  );
  assert.equal(line, "held\n");
  return child;
}

await test("Python names the landing and reviews locks and creates them 0600 under umask 022; the engine takes them", (t) => {
  const { dir, args } = sandbox(t);
  const created = python(
    `os.umask(0o022)
for path in paths:
    with base.bounded_file_lock(orch_ledger, path):
        print(path)`,
    args,
  );
  // Python's `json.dumps` separates with ", ".
  const range = `["${TARGET}", "main", "${RANGE.head}"]`;
  const attempt = `${join(dir, "receipt.json")}.queue-${sha(range)}`;
  const names = [
    join(dir, `land.${sha(TARGET)}.lock.sqlite`),
    join(dir, `land-queue.${sha(attempt)}.lock.sqlite`),
    join(dir, "ledger.jsonl.reviews.lock.sqlite"),
  ];
  assert.equal(created, names.join("\n") + "\n");
  for (const path of names) {
    assert.equal(lstatSync(path).mode & 0o777, 0o600);
    const held = holdLockDb(path);
    assert.equal(held.journalMode, "delete");
    held.release();
  }
});

await test("while the engine holds a landing or reviews lock, Python's blocking, bounded and single attempts are busy", (t) => {
  const { args } = sandbox(t);
  const attempts = `orch_ledger._LOCK_DB_TIMEOUT_SECONDS = 0.05
path = paths[int(sys.argv[3])]
def blocking():
    with orch_ledger._sqlite_lock(path): return "free"
def bounded():
    with base.bounded_file_lock(orch_ledger, path, deadline=time.monotonic() + 0.1): return "free"
def once():
    with orch_ledger._sqlite_lock(path, blocking=False) as got: return "free" if got else "busy"
for attempt in (blocking, bounded, once):
    try: print(attempt())
    except (OSError, TimeoutError): print("busy")`;
  const paths = python("print(*paths, sep='\\n')", args).trimEnd().split("\n");
  for (const [index, path] of paths.entries()) {
    const held = holdLockDb(path);
    assert.equal(python(attempts, [...args, String(index)]), "busy\nbusy\nbusy\n");
    held.release();
    assert.equal(python(attempts, [...args, String(index)]), "free\nfree\nfree\n");
  }
});

const PY_HOLD = `with orch_ledger._sqlite_lock(paths[int(sys.argv[3])]):
    print("held", flush=True)
    sys.stdin.read()`;
const TS_HOLD = `import { holdLockDb } from ${JSON.stringify(module)};
holdLockDb(process.argv[1]);
console.log("held");
process.stdin.resume();`;

await test("while Python holds a landing or reviews lock the engine cannot take it, and either holder's death frees it", async (t) => {
  const { args } = sandbox(t);
  const paths = python("print(*paths, sep='\\n')", args).trimEnd().split("\n");
  const once = `with orch_ledger._sqlite_lock(paths[int(sys.argv[3])], blocking=False) as got:
    print("free" if got else "busy")`;
  for (const [index, path] of paths.entries()) {
    const py = await holder("python3", ["-B", "-c", prelude + PY_HOLD, ...args, String(index)]);
    assert.equal(tryLockDb(path), undefined);
    assert.throws(() => holdLockDb(path, short));
    py.kill("SIGKILL");
    await exited(py);
    const taken = tryLockDb(path);
    assert.ok(taken, "a killed Python holder still held the lock");
    taken.release();
    const ts = await holder(process.execPath, ["--input-type=module", "-e", TS_HOLD, path]);
    assert.equal(python(once, [...args, String(index)]), "busy\n");
    ts.kill("SIGKILL");
    await exited(ts);
    assert.equal(python(once, [...args, String(index)]), "free\n");
  }
});
