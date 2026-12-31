// Node's ports for `mergedResultCheck`: the temporary tree, the check writing to Python's pipe (a
// FIFO that a node child drains as `_pump_check` does, while spawnSync waits for that child), and
// the processes that started during the check and still hold that pipe once it exits (Linux reads
// /proc; other platforms ask lsof and ps). The leftover lines are advisory (cases.md D3). The pump
// opens the FIFO path itself (verifying inode/device and O_NOFOLLOW) so spawnSync only passes the
// standard 3-tuple stdio and compiles under scriptc.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";

import { pythonRegex } from "../../../parity/regex.ts";
import type { CheckOutcome, CheckRequest, CheckRun, Holder, TempTree } from "./merged-result.ts";
import { CHECK_TAIL } from "./merged-result.ts";

const TOOLS = { PATH: "/usr/sbin:/usr/bin:/bin:/sbin", LC_ALL: "C" };
const PID = pythonRegex(String.raw`^[0-9]+\Z`);
const PS_LINE = pythonRegex(String.raw`^ *([0-9]+) (.*)\Z`);
// The pump's last reads end within milliseconds of the check; past this the run defers.
const PUMP_WAIT_MS = 10_000;
/** `_run_check` in a node child, so the pump has an event loop of its own: it starts the request
 * on stdin with stdout and stderr on fd 4, kills it at the timeout, keeps the last `CHECK_TAIL`
 * bytes of fd 3 and, once the check exits, reads at most 16 more times. It prints the outcome and
 * the tail as JSON. Its parent's PID comes as its argument: should that parent be gone before the
 * check starts, it never starts it; should it die later, the pump exits within 100 ms and leaves
 * the check, as Python's dying operator does. */
export const PUMP = `
const parent = Number(process.argv[1]);
const orphaned = () => process.ppid !== parent;
setInterval(() => {
  if (orphaned()) process.exit(1);
}, 100);
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const { Socket } = require("node:net");
const { constants } = require("node:os");
if (orphaned()) process.exit(1);
const [readFd, writeFd] = (() => {
  if (process.argv[2] === undefined) return [3, 4];
  const flags = fs.constants.O_NOFOLLOW ?? 0;
  const r = fs.openSync(process.argv[2], fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | flags);
  const w = fs.openSync(process.argv[2], fs.constants.O_WRONLY | flags);
  for (const fd of [r, w]) {
    const st = fs.fstatSync(fd);
    if (!st.isFIFO() || String(st.ino) !== process.argv[3] || String(st.dev) !== process.argv[4])
      process.exit(1);
  }
  return [r, w];
})();
const { file, args, cwd, env, timeoutMs } = JSON.parse(fs.readFileSync(0, "utf8"));
const chunk = Buffer.alloc(65536);
let tail = Buffer.alloc(0);
const keep = (bytes) => {
  tail = Buffer.concat([tail, bytes]);
  tail = tail.subarray(Math.max(0, tail.length - ${CHECK_TAIL}));
};
let pipe;
const done = (outcome) => {
  if (pipe !== undefined) {
    pipe.pause();
    for (let bytes; (bytes = pipe.read()) !== null; ) keep(bytes);
  }
  for (let drained = 0; drained < 16; drained++) {
    let size;
    try {
      size = fs.readSync(readFd, chunk, 0, chunk.length, null);
    } catch {
      break;
    }
    if (size === 0) break;
    keep(chunk.subarray(0, size));
  }
  fs.writeSync(1, JSON.stringify({ outcome, tail: tail.toString("base64") }));
  process.exit(0);
};
if (orphaned()) process.exit(1);
let child;
try {
  child = spawn(file, args, { cwd, env, stdio: ["ignore", writeFd, writeFd] });
} catch {
  done({ kind: "error" });
}
fs.closeSync(writeFd);
pipe = new Socket({ fd: readFd, readable: true, writable: false });
pipe.on("data", keep);
let late = false;
const timer = setTimeout(() => {
  late = true;
  child.kill("SIGKILL");
}, timeoutMs);
child.on("error", () => done({ kind: "error" }));
child.on("exit", (code, signal) => {
  clearTimeout(timer);
  const status = signal === null ? code : -constants.signals[signal];
  done(late ? { kind: "timeout" } : { kind: "exit", status });
});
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

/** Let a temporary object store find `objects` by itself, for a repository that uses it as an alternate. */
export function nameAlternate(store: string, objects: string): void {
  fs.mkdirSync(`${store}/info`);
  fs.writeFileSync(`${store}/info/alternates`, `${objects}\n`);
}

const keys = (value: object): string => Object.keys(value).sort().join(" ");

/** The pump's outcome: exactly `kind`, or `kind` and `status` for an exit; null otherwise. */
function pumpOutcome(outcome: object): CheckOutcome | null {
  if (!("kind" in outcome)) return null;
  if ((outcome.kind === "timeout" || outcome.kind === "error") && keys(outcome) === "kind")
    return { kind: outcome.kind };
  if (outcome.kind !== "exit" || keys(outcome) !== "kind status" || !("status" in outcome))
    return null;
  const { status } = outcome;
  if (status !== null && (typeof status !== "number" || !Number.isInteger(status))) return null;
  return { kind: "exit", status: status ?? NaN };
}

/** The pump's JSON in a closed world (its own text, exactly its keys, canonical base64, at most
 * `CHECK_TAIL` bytes), or null for anything else. An unknown signal's status is null, read as NaN,
 * which the caller defers. */
export function pumped(stdout: string): CheckRun | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  // Exactly the pump's text: no duplicate keys, spaces or numbers JSON rounds.
  if (JSON.stringify(parsed) !== stdout) return null;
  if (typeof parsed !== "object" || parsed === null || keys(parsed) !== "outcome tail") return null;
  if (!("outcome" in parsed) || !("tail" in parsed)) return null;
  const { outcome, tail } = parsed;
  if (typeof tail !== "string" || typeof outcome !== "object" || outcome === null) return null;
  const output = Buffer.from(tail, "base64");
  if (output.length > CHECK_TAIL || output.toString("base64") !== tail) return null;
  const read = pumpOutcome(outcome);
  return read === null ? null : { outcome: read, output, holders: () => [] };
}

const processes = (): Set<number> =>
  new Set(fs.readdirSync("/proc").flatMap((entry) => (PID.test(entry) ? [Number(entry)] : [])));

/** The processes that hold `pipe`, with their `comm`: asked once this one closed it, and the pipe
 * is new, so only the check's leftovers can. */
function procHolders(pipe: fs.Stats): Holder[] {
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

/** The check under the pump: stdin /dev/null, stdout and stderr on a FIFO at `output`. Any error
 * of node's own (the FIFO, the pump, its JSON) is an error outcome, which the caller defers. */
export function nodeRunCheck(request: CheckRequest, platform: string = process.platform): CheckRun {
  const fds: number[] = [];
  try {
    if (spawnSync("mkfifo", ["-m", "600", "--", request.output], { env: TOOLS }).status !== 0)
      throw new Error("no pipe");
    const read = fs.openSync(request.output, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    fds.push(read);
    fds.push(fs.openSync(request.output, fs.constants.O_WRONLY));
    const pipe = fs.fstatSync(read);
    const { file, args, cwd, env, timeoutMs } = request;
    const result = spawnSync(
      process.execPath,
      ["-e", PUMP, String(process.pid), request.output, String(pipe.ino), String(pipe.dev)],
      {
        input: JSON.stringify({ file, args, cwd, env, timeoutMs }),
        stdio: ["pipe", "pipe", "ignore"],
        env: TOOLS,
        timeout: timeoutMs + PUMP_WAIT_MS,
        killSignal: "SIGKILL",
      },
    );
    const run = result.status === 0 ? pumped(result.stdout.toString("utf8")) : null;
    if (run === null) throw new Error("no tail");
    // A close that fails is an error outcome; close(2) frees the descriptor all the same.
    for (let fd = fds.pop(); fd !== undefined; fd = fds.pop()) fs.closeSync(fd);
    const holders = () => (platform === "linux" ? procHolders(pipe) : lsofHolders(request.output));
    return { ...run, holders };
  } catch {
    return { outcome: { kind: "error" }, output: new Uint8Array(), holders: () => [] };
  } finally {
    for (const fd of fds)
      try {
        fs.closeSync(fd);
      } catch {
        // Nothing more reads or writes it.
      }
  }
}
