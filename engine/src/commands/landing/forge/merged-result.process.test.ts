// `_merged_result_check` (cases.md F17) against Python on real git and real checks, and node's
// check runner, leftover scan and temporary tree on their own.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { spawnExec } from "../../../core/git-node.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import { lsofHolders, mergedResultCheck, nodeRunCheck, nodeTempTree, probeGh } from "./entry.ts";
import type { CheckRequest, CheckRun, MergedResultPorts } from "./entry.ts";
import { fixture, operations, oracle, placed } from "./merged-result-harness.process.test.ts";
import type { MergedOp, PyRecord } from "./merged-result-harness.process.test.ts";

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
// Why the port deferred, for the budget's message.
const REASONS = new Map<string, number>();
type Ours = { result: boolean | "defer"; lines: string[]; reason?: string };

/** The port on node's adapters for one placed operation. */
function ours(
  op: MergedOp & { cwd: string },
  platform?: string,
  runCheck = (request: CheckRequest): CheckRun => nodeRunCheck(request, platform),
): Ours {
  const lines: string[] = [];
  const clock = () => performance.now() / 1000;
  const ports: MergedResultPorts = {
    exec: spawnExec,
    runCheck,
    tree: nodeTempTree,
    clock,
    env: op.env,
    cwd: op.cwd,
    probe: (path, cwd) => probeGh(path, cwd),
    out: (line) => lines.push(line),
  };
  const deadline = op.deadline === null ? null : clock() + op.deadline;
  const input = { ...op, env: op.extra, deadline };
  try {
    return { result: mergedResultCheck(ports, input), lines };
  } catch (error) {
    if (error instanceof Defer) {
      REASONS.set(error.message, (REASONS.get(error.message) ?? 0) + 1);
      return { result: "defer", lines, reason: error.message };
    }
    throw error;
  }
}

void test("the merged-result check decides and prints as _merged_result_check", async () => {
  const root = mkdtempSync(join(tmpdir(), "b6k-"));
  try {
    const fix = fixture(root);
    const ops = operations(fix, 617_17, 3000);
    const sides = { py: join(fix.root, "py"), ts: join(fix.root, "ts") };
    for (const side of Object.values(sides))
      for (const op of ops) mkdirSync(join(side, op.dir, "tmpbase"), { recursive: true });
    // Three Python processes share the operations, in order, while the port runs them here.
    const size = Math.ceil(ops.length / SHARDS);
    const pythons = Array.from({ length: SHARDS }, (_, shard) =>
      oracle(
        ops.slice(shard * size, (shard + 1) * size).map((op) => placed(op, sides.py)),
        fix.root,
        shard,
      ),
    );
    const mine = ops.map((op) => ours(placed(op, sides.ts)));
    const records: PyRecord[] = [];
    for (const python of pythons) {
      assert.equal(await python.done, "0: ");
      for (const line of readFileSync(python.output, "utf8").trimEnd().split("\n"))
        records.push(JSON.parse(line) as PyRecord);
    }
    assert.equal(records.length, ops.length);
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
    const stats = `${deferred} of ${ops.length} deferred: ${JSON.stringify([...REASONS])}`;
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
    const request = (file: string, args: string[], timeoutMs = 30_000) => ({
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
    const started = performance.now();
    // SIGKILL: a check that ignores SIGTERM still dies at the timeout.
    const slow = nodeRunCheck(
      request("sh", ["-c", "trap '' TERM; echo before; exec sleep 30"], 300),
    );
    assert.deepEqual(slow.outcome, { kind: "timeout" });
    assert.equal(Buffer.from(slow.output).toString(), "before\n");
    assert.ok(performance.now() - started < 10_000);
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
  const request = (script: string, output: string) => ({
    file: "sh",
    args: ["-c", script, "sh", join(dir, "other")],
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    timeoutMs: 30_000,
    output: join(dir, output),
  });
  const pids: number[] = [];
  try {
    const started = performance.now();
    const flood = nodeRunCheck(request("yes & exit 0", "flood"));
    pids.push(...flood.holders().map((holder) => holder.pid));
    assert.deepEqual(flood.outcome, { kind: "exit", status: 0 });
    assert.equal(flood.output.length, 8192);
    assert.equal(Buffer.from(flood.output).toString().replaceAll("y\n", "").length < 2, true);
    assert.ok(performance.now() - started < 5000);
    assert.deepEqual(open(), []);
    // Another file on the pipe's device is not the pipe.
    const near = nodeRunCheck(request('sleep 5 > "$1" 2>&1 & echo $!', "near"));
    pids.push(Number(Buffer.from(near.output).toString()));
    assert.deepEqual([near.outcome, near.holders()], [{ kind: "exit", status: 0 }, []]);
    assert.deepEqual(open(), []);
    // spawnSync throws on an empty file name: both ends still close.
    assert.equal(nodeRunCheck({ ...request("", "empty"), file: "" }).outcome.kind, "error");
    assert.deepEqual(open(), []);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It is gone.
      }
    }
    rmSync(dir, { recursive: true, force: true });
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
