// The Q21 state-file oracle: one python3 runs a list of operations on a temp tree with the real
// `orch_landing_base` and `orch_landing_queue_receipt` helpers, and the TypeScript side runs the same
// list on an identical tree, and the path helpers (`posixpath`, `os.makedirs`) are checked directly. Setup operations (raw files, directories, symlinks, modes) run the same
// way on both sides; only the operations under test differ in who runs them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** One operation and its JSON arguments, as both sides read it. */
export type Op = readonly [string, ...unknown[]];
/** `["ok", value, stdout]`, `["raise", kind, message, stdout]` or `["setup"]`. */
export type Outcome = readonly unknown[];

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const oracle = String.raw`
import base64, contextlib, io, json, os, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
base = orch._sibling_module("orch_landing_base")
base.random = types.SimpleNamespace(uniform=lambda low, high: float("inf"))
qr = orch._sibling_module("orch_landing_queue_receipt")
req = json.load(sys.stdin)
os.chdir(req["cwd"])

def kind(exc):
    if isinstance(exc, TimeoutError):
        return "TimeoutError"
    for cls in (OSError, KeyError, TypeError, ValueError):
        if isinstance(exc, cls):
            return cls.__name__
    return type(exc).__name__

def env(values):
    for key, value in values.items():
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value

def bounded(script, clock, deadline):
    # Until L2a ports Python's jittered backoff, the wait polls here as boundedLock does: every
    # 50 ms, within the deadline. Python also reads the clock once for the ceiling a deadline replaces.
    calls, sleeps, readings = [], [], ([] if deadline is None else [0.0]) + list(clock)
    @contextlib.contextmanager
    def lock(path, blocking=True):
        calls.append([path, blocking])
        yield script.pop(0) if not blocking else None
    fake_time = types.SimpleNamespace(monotonic=lambda: readings.pop(0),
                                      sleep=lambda remaining: sleeps.append(min(0.05, remaining)))
    saved_lock, saved_time = core._file_lock, base.time
    core._file_lock, base.time = lock, fake_time
    try:
        with base.bounded_file_lock(core, "held.lock", deadline):
            calls.append("work")
    finally:
        core._file_lock, base.time = saved_lock, saved_time
    return [calls, sleeps]

def setup(op, *args):
    if op == "raw":
        with open(args[0], "wb") as fh:
            fh.write(base64.b64decode(args[1]))
    elif op == "mkdir":
        os.makedirs(args[0], exist_ok=True)
    elif op == "symlink":
        os.symlink(args[0], args[1])
    elif op == "chmod":
        os.chmod(args[0], int(args[1]))

OPS = {
    "target_lock": lambda ledger, target: base.target_lock_path(ledger, target),
    "marker_path": lambda ledger, *key: base.attempt_marker_path(ledger, *key),
    "github_marker_path": lambda fields, values, current: (
        env(values), qr._github_marker_path(core, types.SimpleNamespace(**fields), current))[1],
    "attempt_path": lambda values, receipt, current: (
        env(values), qr._attempt_path(types.SimpleNamespace(receipt=receipt), current))[1],
    "read_marker": lambda path: base.read_attempt_marker(core, path),
    "write_marker": lambda path, payload: base.write_attempt_marker(core, path, payload),
    "clear_marker": lambda path: base.clear_attempt_marker(path),
    "save": lambda values, receipt, decision, enqueued, merge: (env(values), qr.save_queued_receipt(
        core, types.SimpleNamespace(receipt=receipt), decision, enqueued, merge_commit=merge))[1],
    "reported": lambda current, result: qr._reported_queue_status(core, current, result),
    "valid": lambda marker, saved: qr._valid_github_marker(marker, saved),
    "bounded": bounded,
    "split": lambda path: list(os.path.split(path)),
    "join": lambda a, b: os.path.join(a, b),
    "normpath": os.path.normpath,
    "abspath": os.path.abspath,
    "realpath": os.path.realpath,
    "makedirs": lambda path: os.makedirs(path, exist_ok=True),
}

def run(op):
    if op[0] == "setup":
        setup(*op[1:])
        return ["setup"]
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            value = OPS[op[0]](*op[1:])
        return ["ok", value, out.getvalue()]
    except Exception as exc:
        return ["raise", kind(exc), str(exc), out.getvalue()]

print(json.dumps([run(op) for op in req["ops"]]))
`;

/** Python's outcomes for `ops`, run from `cwd`, as the JSON text Python prints (with `NaN`). */
export function python(ops: readonly Op[], cwd: string): string {
  const run = spawnSync("python3", ["-c", oracle], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: cwd, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify({ cwd, ops }),
    maxBuffer: 1 << 28,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

const TEMP_NAME = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** `message` with each `.orch-<random>` temp name as `.orch-*`: the one part only the run decides. */
export function untemp(message: string): string {
  return message
    .split("/.orch-")
    .map((part, index) => {
      let end = 0;
      while (index > 0 && end < part.length && TEMP_NAME.includes(part.charAt(end))) end += 1;
      return index > 0 ? `*${part.slice(end)}` : part;
    })
    .join("/.orch-");
}

/** The setup operations both sides run the same way, with relative paths under `cwd`. */
export function setup(cwd: string, op: string, ...args: unknown[]): void {
  const [first, second] = args as [string, string];
  const at = (path: string) => resolve(cwd, path);
  if (op === "raw") writeFileSync(at(first), Buffer.from(second, "base64"));
  else if (op === "mkdir") mkdirSync(at(first), { recursive: true });
  else if (op === "symlink") symlinkSync(first, at(second));
  else if (op === "chmod") chmodSync(at(first), Number(second));
  else assert.fail(`unknown setup ${op}`);
}

/** Every entry under `dir`: its type, mode and bytes or link target, for a byte-exact tree check. */
export function tree(dir: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (path: string, rel: string) => {
    const stat = lstatSync(path);
    const mode = (stat.mode & 0o7777).toString(8);
    if (stat.isSymbolicLink()) entries[rel] = `link ${readlinkSync(path)}`;
    else if (stat.isFile()) entries[rel] = `file ${mode} ${readFileSync(path).toString("hex")}`;
    else if (stat.isDirectory()) {
      entries[rel] = `dir ${mode}`;
      if ((stat.mode & 0o500) !== 0o500) return;
      for (const name of readdirSync(path).sort()) walk(join(path, name), `${rel}/${name}`);
    } else entries[rel] = "other";
  };
  walk(dir, ".");
  return entries;
}

/** Makes `dir` removable again after a test left a directory without write access. */
export function release(dir: string): void {
  if (lstatSync(dir, { throwIfNoEntry: false }) === undefined) return;
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) return;
    chmodSync(path, 0o700);
    for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(dir);
  rmSync(dir, { recursive: true, force: true });
}
