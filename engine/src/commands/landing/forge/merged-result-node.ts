// Node's ports for `mergedResultCheck`: the temporary tree, the check with its output in a file, and
// the processes that started during the check and still hold that file once it exits (Linux reads
// /proc; other platforms ask lsof and ps). The leftover lines are advisory (cases.md D3). scriptc
// cannot lower spawnSync's file-descriptor stdio, so the native binary cannot carry `nodeRunCheck`.
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import { constants } from "node:os";

import { pythonRegex } from "../../../parity/regex.ts";
import type { CheckOutcome, CheckRequest, CheckRun, Holder, TempTree } from "./merged-result.ts";
import { CHECK_TAIL } from "./merged-result.ts";

const TOOLS = { PATH: "/usr/sbin:/usr/bin:/bin:/sbin", LC_ALL: "C" };
const PID = pythonRegex(String.raw`^[0-9]+\Z`);
const PS_LINE = pythonRegex(String.raw`^ *([0-9]+) (.*)\Z`);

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
    return "code" in error && error.code === "ETIMEDOUT"
      ? { kind: "timeout" }
      : { kind: "error", message: error.message };
  // An unknown signal reads NaN, which the caller defers.
  if (result.signal !== null) return { kind: "exit", status: -constants.signals[result.signal] };
  return { kind: "exit", status: result.status ?? NaN };
}

/** The last `CHECK_TAIL` bytes of the file behind `fd`. */
function tail(fd: number): Uint8Array {
  const size = fs.fstatSync(fd).size;
  const bytes = Buffer.alloc(Math.min(size, CHECK_TAIL));
  return bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length));
}

const processes = (): Set<number> =>
  new Set(fs.readdirSync("/proc").flatMap((entry) => (PID.test(entry) ? [Number(entry)] : [])));

/** The processes absent `before` (which holds this one) that hold `fd`'s file, with their `comm`. */
function procHolders(before: ReadonlySet<number>, fd: number): Holder[] {
  const output = fs.fstatSync(fd);
  const same = (path: string) => {
    try {
      const file = fs.statSync(path);
      return file.ino === output.ino && file.dev === output.dev;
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

/** The check under spawnSync: stdin /dev/null, stdout and stderr appended to the output file. */
export function nodeRunCheck(request: CheckRequest, platform: string = process.platform): CheckRun {
  const fd = fs.openSync(request.output, "a+", 0o600);
  try {
    const before = platform === "linux" ? processes() : new Set<number>();
    let outcome: CheckOutcome;
    try {
      outcome = outcomeOf(
        spawnSync(request.file, request.args, {
          cwd: request.cwd,
          env: request.env,
          stdio: ["ignore", fd, fd],
          timeout: request.timeoutMs,
          killSignal: "SIGKILL",
          shell: false,
        }),
      );
    } catch (error) {
      outcome = { kind: "error", message: error instanceof Error ? error.message : String(error) };
    }
    const holders = platform === "linux" ? procHolders(before, fd) : lsofHolders(request.output);
    return { outcome, output: tail(fd), holders };
  } finally {
    fs.closeSync(fd);
  }
}
