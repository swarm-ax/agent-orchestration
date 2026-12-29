// Loaded only in the worker under test. Pause at the actual atomic receipt publication.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mock } from "node:test";
// Test hooks belong to the worker. A frame temporarily replaces its entire environment.
const {
  TEST_RECEIPT: target,
  TEST_PHASE: phase,
  TEST_LEDGER: ledger,
  TEST_FAIL: fail,
} = process.env;
const journal = process.env.TEST_FSYNC;
const swap = process.env.TEST_SWAP;
const sqlitePhase = process.env.TEST_SQLITE_PHASE;
if (swap !== undefined) {
  // Between dispatch-check's two reads of this file, replace it with a link to the frame pipe.
  const spawn = childProcess.spawnSync;
  let listed = false;
  let done = false;
  const replace = () => {
    done = true;
    fs.rmSync(swap);
    fs.symlinkSync("/dev/stdin", swap);
    fs.writeFileSync(swap + ".swapped", "");
  };
  mock.method(childProcess, "spawnSync", (file: string, ...args: unknown[]) => {
    const result = Reflect.apply(spawn, childProcess, [file, ...args]) as unknown;
    if (basename(file) !== "git") return result;
    // The dispatch watch reads the file before it lists the git configuration.
    if (Array.isArray(args[0]) && args[0].includes("config")) listed = true;
    else if (listed && !done) replace();
    return result;
  });
  // An expected-rung check may start no git process between its reads: swap at its own read too.
  // The caller is the first frame outside this hook, node and the guard, so the watch's read
  // (which the same function reaches through the journal) does not count.
  const caller = () =>
    new Error().stack
      ?.split("\n")
      .slice(1)
      .find(
        (frame) =>
          !["node:", "/regular-file.ts", "/rpc-key-preload.ts"].some((part) =>
            frame.includes(part),
          ),
      );
  for (const name of ["openSync", "readFileSync"] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    mock.method(fs, name, (...args: unknown[]) => {
      if (!done && args[0] === swap && caller()?.includes("/expected-observation.ts") === true)
        replace();
      return Reflect.apply(real, fs, args);
    });
  }
} else if (sqlitePhase !== undefined) {
  // Stop once the reservation is committed ("before" the effect), or "after" the effect, when the
  // result is about to be written. With "full" every receipt write fails as on a full disk.
  const prepare = Reflect.get<DatabaseSync, "prepare">(DatabaseSync.prototype, "prepare");
  let writes = 0;
  mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    const statement = Reflect.apply<DatabaseSync, [string], StatementSync>(prepare, this, [sql]);
    if (!sql.startsWith("INSERT OR REPLACE INTO receipts")) return statement;
    const pause = () => {
      fs.writeSync(1, "paused\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
    };
    return {
      run: (...values: (string | number)[]) => {
        writes++;
        if (sqlitePhase === "full")
          throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
        if (writes === 2 && sqlitePhase === "after") pause();
        const done = statement.run(...values);
        if (writes === 1 && sqlitePhase === "before") pause();
        return done;
      },
    };
  });
} else if (journal !== undefined) {
  // Name each synced path in order; the path in TEST_FAIL cannot be synced.
  const open = fs.openSync;
  const fsync = fs.fsyncSync;
  const names = new Map<number, string>();
  mock.method(fs, "openSync", (path: fs.PathLike, ...args: unknown[]) => {
    const fd = Reflect.apply(open, fs, [path, ...args]) as number;
    names.set(fd, String(path));
    return fd;
  });
  mock.method(fs, "fsyncSync", (fd: number) => {
    const name = names.get(fd) ?? "";
    if (name === fail) throw Object.assign(new Error("disk"), { code: "EIO" });
    fsync(fd);
    fs.appendFileSync(journal, name + "\n");
  });
} else if (target !== undefined) {
  const rename = fs.renameSync;
  const pause = () => {
    fs.writeSync(1, "paused\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
  };
  const open = fs.openSync;
  // The handler is also asked ahead of admission, when this key has no lock yet: wait for the run.
  const lock = join(dirname(target), "lock-" + basename(target).slice(0, 3));
  mock.method(fs, "openSync", (path: fs.PathLike, ...args: unknown[]) => {
    if (path === ledger && fs.existsSync(lock)) {
      if (phase !== "create") pause();
      else if (typeof args[0] === "number" && (args[0] & fs.constants.O_CREAT) !== 0)
        throw new Error("creation failed after reservation");
    }
    return Reflect.apply(open, fs, [path, ...args]) as number;
  });
  mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const match = to === target;
    const final = match && fs.existsSync(target);
    if (final && phase === "after") pause();
    rename(from, to);
    if (match && !final && phase === "before") pause();
  });
} else {
  const absent = (path: unknown) => path === "/usr/bin/flock" || path === "/bin/flock";
  const exists = fs.existsSync;
  mock.method(fs, "existsSync", (path: fs.PathLike) => !absent(path) && exists(path));
  for (const name of ["statSync", "accessSync"] as const) {
    const original = fs[name];
    mock.method(fs, name, (path: fs.PathLike, ...args: unknown[]) => {
      if (absent(path)) throw Object.assign(new Error("missing flock"), { code: "ENOENT" });
      return Reflect.apply(original, fs, [path, ...args]) as unknown;
    });
  }
}
syncBuiltinESMExports();
