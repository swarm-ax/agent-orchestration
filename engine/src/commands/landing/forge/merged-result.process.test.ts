// `_merged_result_check` (cases.md F17) against Python on real git and real checks, and node's
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

// check runner, leftover scan and temporary tree on their own.
import { PROCESS_HANG_TIMEOUT_MS } from "../../../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { lsofHolders, nodeRunCheck, nodeTempTree, PUMP, pumped } from "./entry.ts";
import type { CheckRequest, CheckRun } from "./entry.ts";
import {
  fixture,
  operations,
  oracle,
  ours,
  placed,
  ported,
} from "./merged-result-harness.process.test.ts";
import type { MergedOp, Ours, PyRecord } from "./merged-result-harness.process.test.ts";

const WARNING = "warning: ";
const LEFT = pythonRegex(
  String.raw`^warning: Merged-result check left PID ([0-9]+) \(sleep\) running\Z`,
);
// Lines every F17 row prints somewhere in the run.
const ROWS = [
  "merged-result: conflict",
  "merged-result: invalid merge tree",
  "merged-result: timeout",
  "merged-result: command not found",
  "merged-result: command not found or could not run",
  "merged-result: git exit 128",
  "merged-result: git exit 2",
  "merged-result: git exit -15",
  "merged-result: git exit 5",
  "merged-result: git exit 3",
  "merged-result: exit 1",
  "merged-result: exit 42",
  "merged-result: signal 15",
  "merged-result: signal 9",
  "merged-result: ok",
  "merged-result: tool x y",
  "merged-result: exit 7",
  "merged-result: dirs",
  "merged-result: ro",
  "merged-result: pipe=0",
  "merged-result: seek=1",
];

const SHARDS = 3;
void test("the merged-result check decides and prints as _merged_result_check", async () => {
  const root = mkdtempSync(join(tmpdir(), "b6k-"));
  try {
    const fix = fixture(root);
    const ops = operations(fix, 617_17, 3000);
    const sides = { py: join(fix.root, "py"), ts: join(fix.root, "ts") };
    for (const side of Object.values(sides))
      for (const op of ops) mkdirSync(join(side, op.dir, "tmpbase"), { recursive: true });
    // Three Python processes and three node ones share the operations, in order.
    const size = Math.ceil(ops.length / SHARDS);
    const shards = (side: string) =>
      Array.from({ length: SHARDS }, (_, shard) =>
        ops.slice(shard * size, (shard + 1) * size).map((op) => placed(op, side)),
      );
    const pythons = shards(sides.py).map((slice, shard) => oracle(slice, fix.root, shard));
    const nodes = shards(sides.ts).map((slice, shard) => ported(slice, fix.root, shard));
    const read = async <T>(runs: readonly { output: string; done: Promise<string> }[]) => {
      const records: T[] = [];
      for (const run of runs) {
        assert.equal(await run.done, "0: ");
        for (const line of readFileSync(run.output, "utf8").trimEnd().split("\n"))
          records.push(JSON.parse(line) as T);
      }
      assert.equal(records.length, ops.length);
      return records;
    };
    const records = await read<PyRecord>(pythons);
    const mine = await read<Ours>(nodes);
    // Why the port deferred, for the budget's message.
    const reasons = new Map<string, number>();
    for (const { reason } of mine)
      if (reason !== undefined) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    const seen = new Set<string>();
    let deferred = 0;
    const kept = (lines: readonly string[]) => lines.filter((line) => !line.startsWith(WARNING));
    for (const [index, op] of ops.entries()) {
      const theirs = records[index];
      const own = mine[index];
      assert.ok(theirs !== undefined && own !== undefined);
      for (const line of theirs.lines) seen.add(line);
      if (theirs.result === true) seen.add("passed");
      if (own.result === "defer") {
        // #1646 F1: a defer prints nothing, so Python's run of it prints each line once.
        assert.deepEqual(own.lines, [], `op ${index} deferred after output: ${JSON.stringify(op)}`);
        deferred++;
        continue;
      }
      const label = `op ${index}: ${JSON.stringify(op)}`;
      assert.equal(theirs.raised, undefined, label);
      assert.deepEqual([own.result, kept(own.lines)], [theirs.result, kept(theirs.lines)], label);
    }
    for (const side of Object.values(sides))
      for (const op of ops)
        assert.deepEqual(readdirSync(join(side, op.dir, "tmpbase")), [], `${side} ${op.dir}`);
    const stats = `${deferred} of ${ops.length} deferred: ${JSON.stringify([...reasons])}`;
    assert.deepEqual(
      [...ROWS, "passed"].filter((row) => !seen.has(row)),
      [],
      stats,
    );
    assert.ok(deferred / ops.length < 0.05, stats);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("a check that leaves processes behind gets a warning for each, from /proc or lsof", () => {
  const root = mkdtempSync(join(tmpdir(), "b6k-left-"));
  try {
    const fix = fixture(root);
    for (const platform of ["linux", "darwin"]) {
      const dir = join(fix.root, platform);
      mkdirSync(dir);
      const op = {
        dir: "",
        cwd: dir,
        env: { PATH: fix.path, TMPDIR: dir },
        root: fix.repo,
        tip: fix.shas.tip,
        head: fix.shas.clean,
        command: ["sh", "-c", "sleep 30 & sleep 30 & echo started; exit 1"],
        extra: [],
        deadline: null,
      };
      const done = ours(op, platform);
      const pids = done.lines.flatMap((line) => {
        const match = LEFT.exec(line);
        return match?.[1] === undefined ? [] : [Number(match[1])];
      });
      for (const pid of pids) process.kill(pid, "SIGKILL");
      assert.equal(done.result, false);
      assert.equal(pids.length, 2, done.lines.join("\n"));
      assert.ok(pids[0] !== undefined && pids[1] !== undefined && pids[0] < pids[1]);
      assert.deepEqual(done.lines.slice(2), [
        "warning: The Merged-result check must not leave background processes behind. Edit the check to stop and wait for every process it starts.",
        "merged-result: started",
        "merged-result: exit 1",
      ]);
      assert.deepEqual(readdirSync(dir), []);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** One operation: a clean merge whose check is `sh -c "exit 0"`, under `deadline` seconds. */
function single(root: string, deadline: number | null): MergedOp & { cwd: string } {
  const fix = fixture(root);
  mkdirSync(join(fix.root, "side", "tmpbase"), { recursive: true });
  const op = {
    dir: "",
    env: { PATH: fix.path, TMPDIR: "@/tmpbase" },
    root: fix.repo,
    tip: fix.shas.tip,
    head: fix.shas.clean,
    command: ["sh", "-c", "exit 0"],
    extra: [],
    deadline,
  };
  return placed(op, join(fix.root, "side"));
}

/** `_merged_result_check` on `op`, run by the real Python oracle. */
async function pythonOf(op: MergedOp & { cwd: string }, root: string): Promise<PyRecord> {
  const run = oracle([op], root, 9);
  assert.equal(await run.done, "0: ");
  return JSON.parse(readFileSync(run.output, "utf8")) as PyRecord;
}

void test("the deadline is read before the leftover scan, as Python joins its observer last (F2)", async () => {
  const root = mkdtempSync(join(tmpdir(), "b6k-late-"));
  try {
    const op = single(root, 2);
    assert.deepEqual(await pythonOf(op, root), { result: true, lines: [] });
    // The lsof path, with a scan that ends after the deadline.
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    const slow = (request: CheckRequest): CheckRun => {
      const run = nodeRunCheck(request, "darwin");
      const holders = () => {
        Atomics.wait(sleeper, 0, 0, 2500);
        return run.holders();
      };
      return { ...run, holders };
    };
    assert.deepEqual(ours(op, "darwin", slow), { result: true, lines: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("an output pipe node cannot make defers without a path, and its directory goes (F3)", async () => {
  const root = mkdtempSync(join(tmpdir(), "b6k-lost-"));
  try {
    const op = single(root, null);
    assert.deepEqual(await pythonOf(op, root), { result: true, lines: [] });
    const lost = (request: CheckRequest): CheckRun =>
      nodeRunCheck({ ...request, output: join(request.output, "missing", "out") });
    const done = ours(op, undefined, lost);
    assert.equal(done.result, "defer");
    assert.ok(done.reason !== undefined && !done.reason.includes("/"), done.reason);
    assert.deepEqual(readdirSync(join(op.cwd, "tmpbase")), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("the lsof scan reads ps's padded PIDs and leaves this process out", () => {
  const calls: string[][] = [];
  const holders = lsofHolders("/o", (file, args) => {
    calls.push([file, ...args]);
    return file === "lsof" ? `12\n345\n${process.pid}\nx\n` : "   12 sleep\n  345 my tool\nbad\n";
  });
  assert.deepEqual(calls, [
    ["lsof", "-t", "--", "/o"],
    ["ps", "-o", "pid=", "-o", "ucomm=", "-p", "12,345"],
  ]);
  assert.deepEqual(holders, [
    { pid: 12, name: "sleep" },
    { pid: 345, name: "my tool" },
  ]);
});

void test("node's check runner keeps the output's tail, kills at the timeout and reports a spawn error", () => {
  const dir = mkdtempSync(join(tmpdir(), "b6k-run-"));
  try {
    let runs = 0;
    const request = (file: string, args: string[], timeoutMs = PROCESS_HANG_TIMEOUT_MS) => ({
      file,
      args,
      cwd: dir,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      timeoutMs,
      output: join(dir, `out-${runs++}`),
    });
    const long = nodeRunCheck(
      request("sh", ["-c", "head -c 9000 /dev/zero | tr '\\000' x; printf end; exit 4"]),
    );
    assert.deepEqual(long.outcome, { kind: "exit", status: 4 });
    assert.equal(long.output.length, 8192);
    // Python's pipe: a FIFO only this user opens, which a check cannot seek (F1).
    const fifo = statSync(join(dir, "out-0"));
    assert.deepEqual([fifo.isFIFO(), fifo.mode & 0o777], [true, 0o600]);
    const seek = nodeRunCheck(request("python3", ["-c", "import os; os.lseek(1, 0, 1)"]));
    assert.deepEqual(seek.outcome, { kind: "exit", status: 1 });
    assert.ok(Buffer.from(seek.output).toString().endsWith("OSError: [Errno 29] Illegal seek\n"));
    assert.equal(Buffer.from(long.output).toString("latin1"), `${"x".repeat(8189)}end`);
    // SIGKILL: a check that ignores SIGTERM still dies at the timeout.
    const slow = nodeRunCheck(
      request("sh", ["-c", "trap '' TERM; echo before; exec sleep infinity"], 300), // timeout-contract: exercise forced termination
    );
    assert.deepEqual(slow.outcome, { kind: "timeout" });
    assert.equal(Buffer.from(slow.output).toString(), "before\n");
    const signal = nodeRunCheck(request("sh", ["-c", "kill -TERM $$"]));
    assert.deepEqual(signal.outcome, { kind: "exit", status: -15 });
    const empty = nodeRunCheck(request("", []));
    assert.equal(empty.outcome.kind, "error");
    // An output node cannot make is an error outcome, not an exception (F3).
    const lost = nodeRunCheck({ ...request("true", []), output: join(dir, "missing", "out") });
    assert.deepEqual(
      [lost.outcome, lost.output.length, lost.holders()],
      [{ kind: "error" }, 0, []],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("node's pump bounds a writer that outlives the check, as `_pump_check` does, and leaves no descriptor", () => {
  const dir = mkdtempSync(join(tmpdir(), "b6k-pump-"));
  // This process's descriptors on files in `dir` (Linux names each one in /proc/self/fd).
  const open = () =>
    process.platform !== "linux"
      ? []
      : readdirSync("/proc/self/fd").flatMap((fd) => {
          try {
            const link = readlinkSync(`/proc/self/fd/${fd}`);
            return link.startsWith(dir) ? [link] : [];
          } catch {
            return [];
          }
        });
  const ready = join(dir, "ready");
  const writer = join(dir, "writer");
  const request = (script: string, output: string) => ({
    file: "sh",
    args: ["-c", script, "sh", join(dir, "other"), ready, writer],
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    output: join(dir, output),
  });
  const pids: number[] = [];
  try {
    assert.equal(spawnSync("mkfifo", [ready]).status, 0);
    // Wait for a full tail before exiting. The background process keeps the output FIFO open
    // across the handshake and keeps writing after it, so the pump cannot wait for EOF.
    const flood = nodeRunCheck(
      request(
        '(yes | head -n 4096; echo ready > "$2"; exec yes) & echo $! > "$3"; read -r ready < "$2"',
        "flood",
      ),
    );
    assert.deepEqual(flood.outcome, { kind: "exit", status: 0 });
    assert.equal(flood.output.length, 8192);
    assert.equal(Buffer.from(flood.output).toString().replaceAll("y\n", "").length < 2, true);
    assert.deepEqual(open(), []);
    // More than the pipe holds: the pump drains it while the check runs.
    const big = nodeRunCheck(request("head -c 200000 /dev/zero | tr '\\000' z; exit 3", "big"));
    assert.deepEqual(big.outcome, { kind: "exit", status: 3 });
    assert.equal(Buffer.from(big.output).toString(), "z".repeat(8192));
    // Another file on the pipe's device is not the pipe.
    const near = nodeRunCheck(request('sleep 5 > "$1" 2>&1 & echo $!', "near"));
    pids.push(Number(Buffer.from(near.output).toString()));
    assert.deepEqual([near.outcome, near.holders()], [{ kind: "exit", status: 0 }, []]);
    assert.deepEqual(open(), []);
    // spawnSync throws on an empty file name: both ends still close.
    assert.equal(nodeRunCheck({ ...request("", "empty"), file: "" }).outcome.kind, "error");
    assert.deepEqual(open(), []);
  } finally {
    if (existsSync(writer)) pids.push(Number(readFileSync(writer, "utf8")));
    for (const pid of pids) signalled(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("the pump's JSON reads in a closed world: anything else is no run", () => {
  const read = (text: string) => {
    const run = pumped(text);
    return run === null ? null : [run.outcome, Buffer.from(run.output).toString(), run.holders()];
  };
  const json = (outcome: unknown, tail: unknown = "eg==") => JSON.stringify({ outcome, tail });
  assert.deepEqual(read(json({ kind: "exit", status: 3 })), [{ kind: "exit", status: 3 }, "z", []]);
  assert.deepEqual(read(json({ kind: "exit", status: null })), [
    { kind: "exit", status: NaN },
    "z",
    [],
  ]);
  // The same keys in another order are the same JSON.
  const reordered = '{"tail":"eg==","outcome":{"status":3,"kind":"exit"}}';
  assert.deepEqual(read(reordered), [{ kind: "exit", status: 3 }, "z", []]);
  for (const kind of ["timeout", "error"]) {
    assert.deepEqual(read(json({ kind })), [{ kind }, "z", []]);
    assert.equal(read(json({ kind, status: 1 })), null);
  }
  const full = Buffer.alloc(8192, "z").toString("base64");
  assert.equal(read(json({ kind: "exit", status: 0 }, full))?.[1], "z".repeat(8192));
  const malformed = [
    "",
    "null",
    "[]",
    JSON.stringify({ tail: "" }),
    JSON.stringify({ outcome: { kind: "exit", status: 1 } }),
    json(null),
    json("exit"),
    json({ kind: "exit", status: 1 }, 5),
    json({ kind: "exit", status: 0 }, Buffer.alloc(8193).toString("base64")),
    json({ status: 1 }),
    json({ kind: "exit" }),
    json({ kind: "exit", status: "1" }),
    json({ kind: "other", status: 1 }),
    json({ kind: "exit", status: 1, extra: 0 }),
    JSON.stringify({ outcome: { kind: "exit", status: 1 }, tail: "", extra: 0 }),
    '{"outcome":{"kind":"exit","status":1},"tail":"","__proto__":0}',
    json({ kind: "exit", status: 1 }, "eg"),
    json({ kind: "exit", status: 1 }, "e g=="),
    // Only what the pump writes: one key each, integer statuses, no spaces.
    '{"outcome":{"kind":"exit","status":1},"tail":"eg==","tail":"eg=="}',
    '{"outcome":{"kind":"exit","status":1e999},"tail":""}',
    '{"outcome":{"kind":"exit","status":1e-999},"tail":""}',
    json({ kind: "exit", status: 1.5 }),
    ` ${json({ kind: "exit", status: 1 })}`,
    "merged-result: exit 1",
  ];
  for (const text of malformed) assert.equal(read(text), null, text);
});

void test("a pump that dies is an error outcome, which defers without a path, and no node outlives node (F3)", async () => {
  // Absolute: the check runs in another cwd than node.
  const root = resolve(mkdtempSync(join(tmpdir(), "b6k-dead-")));
  const pids: number[] = [];
  try {
    // The check kills the pump that runs it.
    const op = { ...single(root, null), command: ["sh", "-c", "kill -9 $PPID; exit 0"] };
    const done = ours(op);
    assert.equal(done.result, "defer");
    assert.ok(done.reason !== undefined && !done.reason.includes("/"), done.reason);
    assert.deepEqual(readdirSync(join(op.cwd, "tmpbase")), []);
    // Node dies by SIGKILL during a check: its pump exits soon after, and the check stays.
    const ids = join(root, "ids");
    const script = `import { nodeRunCheck } from ${JSON.stringify(import.meta.resolve("./entry.ts"))};
nodeRunCheck({ file: "sh", args: ["-c", 'echo $PPID $$ > "$1.new"; mv "$1.new" "$1"; exec sleep 30', "sh", ${JSON.stringify(ids)}], cwd: ${JSON.stringify(root)}, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, timeoutMs: ${PROCESS_HANG_TIMEOUT_MS}, output: ${JSON.stringify(join(root, "fifo"))} });`;
    const engine = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: "ignore",
    });
    const alive = (pid: number) => {
      const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
      return state.stdout.trim() !== "" && !state.stdout.trim().startsWith("Z");
    };
    const until = async (ready: () => boolean) => {
      for (let waited = 0; !ready() && waited < 10_000; waited += 50)
        await new Promise((wake) => setTimeout(wake, 50));
      return ready();
    };
    assert.ok(await until(() => existsSync(ids)));
    const [pump = 0, check = 0] = readFileSync(ids, "utf8").trim().split(" ").map(Number);
    pids.push(pump, check);
    engine.kill("SIGKILL");
    assert.ok(await until(() => !alive(pump)), "the pump outlived node");
    assert.ok(alive(check));
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It is gone.
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

void test("an open or close of node's own that fails is an error outcome that keeps no descriptor (F2)", () => {
  const dir = mkdtempSync(join(tmpdir(), "b6k-inject-"));
  // node's own fs, whose functions the port's module sees once synced.
  type Fs = {
    openSync: (path: string, flags: number, mode?: number) => number;
    closeSync: (fd: number) => void;
    constants: { O_WRONLY: number };
  };
  const fs = createRequire(import.meta.url)("node:fs") as Fs;
  const real = { open: fs.openSync, close: fs.closeSync };
  const swap = (open: Fs["openSync"], close: Fs["closeSync"]) => {
    fs.openSync = open;
    fs.closeSync = close;
    syncBuiltinESMExports();
  };
  const failure = (code: string) => Object.assign(new Error(code), { code });
  // Linux and macOS both list this process's descriptors in /dev/fd.
  const count = () => readdirSync("/dev/fd").length;
  const request = (output: string) => ({
    file: "true",
    args: [],
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    output: join(dir, output),
  });
  try {
    const before = count();
    for (const [index, code] of ["EMFILE", "ENOSPC", "EIO", "EMFILE", "ENOSPC", "EIO"].entries()) {
      // The FIFO's write end, the second open, fails.
      swap((path, flags, mode) => {
        if (flags === fs.constants.O_WRONLY) throw failure(code);
        return real.open(path, flags, mode);
      }, real.close);
      const run = nodeRunCheck(request(`open-${index}`));
      swap(real.open, real.close);
      assert.deepEqual([run.outcome, run.output.length], [{ kind: "error" }, 0], code);
    }
    assert.equal(count(), before);
    // A close that fails still frees its descriptor, as close(2) does (F5).
    swap(real.open, (fd) => {
      real.close(fd);
      throw failure("EIO");
    });
    const closed = nodeRunCheck(request("close"));
    swap(real.open, real.close);
    assert.deepEqual(closed.outcome, { kind: "error" });
    assert.equal(count(), before);
  } finally {
    swap(real.open, real.close);
    rmSync(dir, { recursive: true, force: true });
  }
});

// Whether `pid` took the signal (a process that is gone does not). Never 0, this process group.
function signalled(pid: number, name: NodeJS.Signals | 0): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false;
  }
}

void test("a pump whose node dies while it starts never starts the check (F3)", async () => {
  const root = resolve(mkdtempSync(join(tmpdir(), "b6k-race-")));
  const started = () => readdirSync(root).filter((name) => name.startsWith("started-"));
  const pumps: number[] = [];
  try {
    for (let run = 0; run < 50; run++) {
      const fifo = join(root, `fifo-${run}`);
      const request = join(root, `request-${run}.json`);
      assert.equal(spawnSync("mkfifo", ["-m", "600", "--", fifo]).status, 0);
      const marker = join(root, `started-${run}`);
      const check = { file: "sh", args: ["-c", 'echo $$ > "$1"; exec sleep 30', "sh", marker] };
      const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin" };
      writeFileSync(
        request,
        JSON.stringify({ ...check, cwd: root, env, timeoutMs: PROCESS_HANG_TIMEOUT_MS }),
      );
      // The parent starts the pump with its own PID, as nodeRunCheck does, and dies at once.
      const parent = '"$1" -e "$2" "$$" < "$3" 3<>"$4" 4>"$4" & echo $! > "$5"; kill -9 $$';
      const pid = join(root, `pump-${run}`);
      const args = ["-c", parent, "sh", process.execPath, PUMP, request, fifo, pid];
      spawnSync("sh", args, { stdio: "ignore" });
      pumps.push(Number(readFileSync(pid, "utf8")));
    }
    // Every pump exits on its own; one that missed its parent's death waits on its check.
    const alive = () => pumps.filter((pid) => signalled(pid, 0));
    for (let wait = 10; alive().length > 0 && wait < 5000; wait *= 2)
      await new Promise((wake) => setTimeout(wake, wait));
    assert.deepEqual([alive(), started()], [[], []]);
  } finally {
    for (const name of started())
      signalled(Number(readFileSync(join(root, name), "utf8")), "SIGKILL");
    for (const pid of pumps) signalled(pid, "SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

void test("node's temporary tree removes read-only directories and reports a tree it cannot remove", () => {
  const base = mkdtempSync(join(tmpdir(), "b6k-tree-"));
  try {
    const made = nodeTempTree.make(join(base, "orch-merged-result-"));
    nodeTempTree.mkdir(join(made, "ro"));
    writeFileSync(join(made, "ro", "f"), "x");
    chmodSync(join(made, "ro"), 0o500);
    chmodSync(made, 0o500);
    assert.equal(nodeTempTree.remove(made), true);
    assert.deepEqual(readdirSync(base), []);
    if (process.getuid?.() === 0) return;
    const stuck = nodeTempTree.make(join(base, "orch-merged-result-"));
    chmodSync(base, 0o500);
    try {
      assert.equal(nodeTempTree.remove(stuck), false);
    } finally {
      chmodSync(base, 0o700);
    }
    assert.equal(nodeTempTree.remove(stuck), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
