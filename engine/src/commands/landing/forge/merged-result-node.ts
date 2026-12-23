// Node's ports for `mergedResultCheck`: the temporary tree, the check writing to Python's pipe (a
// FIFO that a thread drains as `_pump_check` does while spawnSync waits), and the processes that
// started during the check and still hold that pipe once it exits (Linux reads /proc; other
// platforms ask lsof and ps). The leftover lines are advisory (cases.md D3). scriptc cannot lower
// spawnSync's file-descriptor stdio, so the native binary cannot carry `nodeRunCheck`.
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import { constants } from "node:os";
import { Worker } from "node:worker_threads";

import { pythonRegex } from "../../../parity/regex.ts";
import type { CheckOutcome, CheckRequest, CheckRun, Holder, TempTree } from "./merged-result.ts";
import { CHECK_TAIL } from "./merged-result.ts";

const TOOLS = { PATH: "/usr/sbin:/usr/bin:/bin:/sbin", LC_ALL: "C" };
const PID = pythonRegex(String.raw`^[0-9]+\Z`);
const PS_LINE = pythonRegex(String.raw`^ *([0-9]+) (.*)\Z`);
// The pump's last reads end within a few milliseconds; past this the run defers.
const PUMP_WAIT_MS = 10_000;
/** `_pump_check` on a thread: the pipe's last `CHECK_TAIL` bytes; once the check exits (`stop`),
 * at most 16 more reads. `state` is [stop, done (1, or 2 when a read failed), tail size]. */
const PUMP = `
const { workerData: { fd, shared } } = require("node:worker_threads");
const { readSync } = require("node:fs");
const state = new Int32Array(shared, 0, 3);
const chunk = Buffer.alloc(65536);
let tail = Buffer.alloc(0);
let drained = 0;
try {
  for (;;) {
    const stop = Atomics.load(state, 0) === 1;
    if (stop && ++drained > 16) break;
    let size;
    try {
      size = readSync(fd, chunk, 0, chunk.length, null);
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
      if (stop) break;
      Atomics.wait(state, 0, 0, 1);
      continue;
    }
    if (size === 0) break;
    tail = Buffer.concat([tail, chunk.subarray(0, size)]);
    tail = tail.subarray(Math.max(0, tail.length - ${CHECK_TAIL}));
  }
  new Uint8Array(shared, 12).set(tail);
  Atomics.store(state, 2, tail.length);
  Atomics.store(state, 1, 1);
} catch {
  Atomics.store(state, 1, 2);
}
Atomics.notify(state, 1);
`;

/** `_resetperms` on every directory below `path`, so the second removal can list and unlink. */
function reset(path: string): void {
  try {
    if (!fs.lstatSync(path).isDirectory()) return;
    fs.chmodSync(path, 0o700);
    for (const entry of fs.readdirSync(path)) reset(`${path}/${entry}`);
  } catch {
    // The second removal decides.
  }
}

export const nodeTempTree: TempTree = {
  make: (prefix) => fs.mkdtempSync(prefix),
  mkdir: (path) => fs.mkdirSync(path),
  remove(path) {
    for (const last of [false, true]) {
      try {
        fs.rmSync(path, { recursive: true, force: true });
        return true;
      } catch {
        if (!last) reset(path);
      }
    }
    return false;
  },
};

function outcomeOf(result: SpawnSyncReturns<Buffer>): CheckOutcome {
  const error = result.error;
  if (error)
    return "code" in error && error.code === "ETIMEDOUT" ? { kind: "timeout" } : { kind: "error" };
  // An unknown signal reads NaN, which the caller defers.
  if (result.signal !== null) return { kind: "exit", status: -constants.signals[result.signal] };
  return { kind: "exit", status: result.status ?? NaN };
}

const processes = (): Set<number> =>
  new Set(fs.readdirSync("/proc").flatMap((entry) => (PID.test(entry) ? [Number(entry)] : [])));

/** The processes absent `before` (which holds this one) that hold `pipe`, with their `comm`. */
function procHolders(before: ReadonlySet<number>, pipe: fs.Stats): Holder[] {
  const same = (path: string) => {
    try {
      const file = fs.statSync(path);
      return file.ino === pipe.ino && file.dev === pipe.dev;
    } catch {
      return false;
    }
  };
  const holders: Holder[] = [];
  for (const pid of processes()) {
    if (before.has(pid)) continue;
    try {
      if (!fs.readdirSync(`/proc/${pid}/fd`).some((entry) => same(`/proc/${pid}/fd/${entry}`)))
        continue;
      const comm = fs.readFileSync(`/proc/${pid}/comm`, "utf8");
      holders.push({ pid, name: comm.endsWith("\n") ? comm.slice(0, -1) : comm });
    } catch {
      // It exited during the scan.
    }
  }
  return holders;
}

const toolOutput = (file: string, args: string[]): string => {
  const result = spawnSync(file, args, { env: TOOLS, encoding: "utf8", timeout: 5000 });
  return result.error ? "" : result.stdout;
};

/** `lsof -t -- path`, then each process's `ucomm` from ps (which pads PIDs to its column). */
export function lsofHolders(path: string, run = toolOutput): Holder[] {
  const pids = run("lsof", ["-t", "--", path])
    .split("\n")
    .flatMap((line) => (PID.test(line) ? [Number(line)] : []))
    .filter((pid) => pid !== process.pid);
  const holders: Holder[] = [];
  for (const line of run("ps", ["-o", "pid=", "-o", "ucomm=", "-p", pids.join(",")]).split("\n")) {
    const match = PS_LINE.exec(line);
    if (match?.[1] !== undefined) holders.push({ pid: Number(match[1]), name: match[2] ?? "" });
  }
  return holders;
}

const close = (fd: number): void => {
  try {
    fs.closeSync(fd);
  } catch {
    // Nothing more reads or writes it.
  }
};

function spawned(request: CheckRequest, write: number): CheckOutcome {
  try {
    return outcomeOf(
      spawnSync(request.file, request.args, {
        cwd: request.cwd,
        env: request.env,
        stdio: ["ignore", write, write],
        timeout: request.timeoutMs,
        killSignal: "SIGKILL",
        shell: false,
      }),
    );
  } catch {
    return { kind: "error" };
  }
}

/** The check under spawnSync: stdin /dev/null, stdout and stderr on a FIFO at `output`. Any error
 * of node's own is an error outcome, which the caller defers. */
export function nodeRunCheck(request: CheckRequest, platform: string = process.platform): CheckRun {
  const fds: number[] = [];
  try {
    if (spawnSync("mkfifo", ["-m", "600", "--", request.output], { env: TOOLS }).status !== 0)
      throw new Error("no pipe");
    const read = fs.openSync(request.output, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    fds.push(read);
    const write = fs.openSync(request.output, fs.constants.O_WRONLY);
    fds.push(write);
    const pipe = fs.fstatSync(read);
    const before = platform === "linux" ? processes() : new Set<number>();
    const state = new Int32Array(new SharedArrayBuffer(12 + CHECK_TAIL), 0, 3);
    new Worker(PUMP, { eval: true, workerData: { fd: read, shared: state.buffer } }).unref();
    // The pump owns `read`: should it not finish, it stays open, so no other file takes its number.
    fds.length = 0;
    const outcome = spawned(request, write);
    close(write);
    Atomics.store(state, 0, 1);
    Atomics.notify(state, 0);
    if (Atomics.wait(state, 1, 0, PUMP_WAIT_MS) === "timed-out") throw new Error("no tail");
    close(read);
    if (Atomics.load(state, 1) !== 1) throw new Error("no tail");
    const output = new Uint8Array(state.buffer, 12, Atomics.load(state, 2)).slice();
    const holders = () =>
      platform === "linux" ? procHolders(before, pipe) : lsofHolders(request.output);
    return { outcome, output, holders };
  } catch {
    return { outcome: { kind: "error" }, output: new Uint8Array(), holders: () => [] };
  } finally {
    for (const fd of fds) close(fd);
  }
}
