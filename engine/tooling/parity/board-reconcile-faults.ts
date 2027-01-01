// Forge cache faults for `board --reconcile`, injected alike into the engine and into Python.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const CACHE = ".forge-states.json";
export const LOCK = CACHE + ".lock.sqlite";

/**
 * `busy`: another writer holds the lock throughout. `late`: it takes the lock, and creates the file
 * if there is none, once the board ranks. `replace`: the disk is full when the cache is replaced.
 */
export type Fault = "busy" | "late" | "replace";

/** A permanent lock file as either writer leaves it. */
export function guard(home: string): DatabaseSync {
  const path = join(home, LOCK);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE IF NOT EXISTS guard(id INTEGER PRIMARY KEY CHECK(id=1))");
  db.exec("INSERT OR IGNORE INTO guard VALUES(1); PRAGMA user_version=1");
  fs.chmodSync(path, 0o600);
  return db;
}

/** Runs the engine with `fault`, and a clock that runs the lock wait out at once. */
export function withFault<T>(home: string, fault: Fault | undefined, run: () => T): T {
  if (fault === undefined) return run();
  const { openSync, renameSync } = fs;
  const now = performance.now.bind(performance);
  let held: DatabaseSync | undefined;
  const hold = (): void => {
    if (held !== undefined) return;
    const mode = fs.statSync(home).mode;
    fs.chmodSync(home, 0o700);
    held = guard(home);
    held.exec("BEGIN EXCLUSIVE");
    fs.chmodSync(home, mode);
  };
  let reads = 0;
  let skipped = 0;
  if (fault === "busy") hold();
  if (fault !== "replace") performance.now = () => now() + (skipped += 4_000);
  fs.openSync = (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
    // The ranking reads each plan again, after the board admitted the lock.
    if (fault === "late" && String(path).endsWith("a.md") && ++reads === 2) hold();
    return openSync(path, flags, mode);
  };
  fs.renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    if (fault === "replace" && String(to).endsWith(CACHE))
      throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    renameSync(from, to);
  };
  syncBuiltinESMExports();
  try {
    return run();
  } finally {
    fs.openSync = openSync;
    fs.renameSync = renameSync;
    performance.now = now;
    syncBuiltinESMExports();
    held?.close();
  }
}

/** `orch.py` with the fault named by `argv[1]`; `late` fails each lock taken to write. */
export const PYTHON = `
import errno, os, runpy, sqlite3, sys
fault, script = sys.argv[1:3]
sys.argv = sys.argv[2:]
connect, replace = sqlite3.connect, os.replace
def writing(frame):
    while frame:
        name = frame.f_code.co_name
        if name in ("reconcile_issue_signatures", "_save"): return True
        if name == "_forge_states": return "updated" in frame.f_locals
        frame = frame.f_back
    return False
def faulty_connect(path, *args, **kwargs):
    if str(path).endswith("${LOCK}") and (fault == "busy" or fault == "late" and writing(sys._getframe())):
        raise sqlite3.OperationalError("held")
    return connect(path, *args, **kwargs)
def faulty_replace(source, target, **kwargs):
    if fault == "replace" and str(target).endswith("${CACHE}"):
        raise OSError(errno.ENOSPC, "no space left", str(target))
    return replace(source, target, **kwargs)
sqlite3.connect, os.replace = faulty_connect, faulty_replace
sys.path.insert(0, os.path.dirname(script))
runpy.run_path(script, run_name="__main__")
`;
