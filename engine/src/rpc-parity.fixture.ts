import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { TestContext } from "node:test";

import { pythonRegex } from "./parity/regex.ts";

// Runs one RPC request in both engines, at the same paths, and lists every file it leaves.

const cli = new URL("./cli.ts", import.meta.url).pathname;
const bridge = new URL("../bridge.py", import.meta.url).pathname;
export const DEFER = '{"status":"defer"}\n';

export type Reply = { id: unknown; result?: { status: number }; error?: { code: number } };
export type Run = { status: number | null; stdout: string; stderr: string; files: string[] };
type Request = { jsonrpc: string; id?: unknown; method: string; params: object };
export type Box = Record<"root" | "config" | "cwd" | "ledger", string> & {
  env: NodeJS.ProcessEnv;
  umask?: number;
};
export type Prepare = (box: Box) => void;

export function makeBox(t: TestContext): Box {
  const root = fs.mkdtempSync(join(tmpdir(), "rpc-batch-"));
  const config = join(root, "home/.config/agent-orchestration");
  t.after(() => clear(root, config));
  return {
    root,
    config,
    cwd: join(root, "cwd"),
    ledger: join(config, "ledger.jsonl"),
    env: {
      HOME: join(root, "home"),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: join(config, "assets.yaml"),
    },
  };
}

/** A read-only folder must be opened again before it can be removed. */
function clear(root: string, config: string) {
  for (const path of [config, join(config, "plans"), join(config, ".idempotency")])
    if (fs.existsSync(path) && fs.statSync(path).isDirectory()) fs.chmodSync(path, 0o700);
  fs.rmSync(root, { recursive: true, force: true });
}

/** Both engines run at the same paths, one after the other, so every byte can be compared. */
export function reset(box: Box, prepare: Prepare): void {
  clear(box.root, box.config);
  fs.mkdirSync(box.config, { recursive: true });
  fs.mkdirSync(box.cwd);
  fs.writeFileSync(
    join(box.config, "assets.yaml"),
    "preferences:\n  runtime:\n    durability: off\n",
  );
  fs.writeFileSync(join(box.cwd, "page.json"), '{"threads":[],"next":null}');
  const host = join(box.root, "home/.local/state/agent-orchestration");
  fs.mkdirSync(host, { recursive: true });
  fs.writeFileSync(join(host, "host-id"), "0".repeat(32) + "\n", { mode: 0o600 });
  prepare(box);
}

const randomId = pythonRegex("[0-9a-f]{32}", "g");

export const clock = pythonRegex('"ts":"[^"]*"', "g");
const plain = (text: string) => text.replaceAll(randomId, "ID").replaceAll(clock, "TS");

/**
 * Every entry with its mode and content. Random row ids, clocks and SQLite pages are left out to
 * compare two engines; `exact` takes the bytes as they are, to see that nothing changed.
 */
export function files(root: string, exact = false): string[] {
  const seen: string[] = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const path = join(dir, name);
      const info = fs.lstatSync(path);
      const entry = `${plain(path.slice(root.length))} ${(info.mode & 0o777).toString(8)} `;
      if (info.isDirectory()) {
        seen.push(entry + "directory");
        walk(path);
      } else if (info.isSymbolicLink()) seen.push(entry + "to " + fs.readlinkSync(path));
      else if (exact && (info.mode & 0o400) !== 0)
        seen.push(entry + createHash("sha256").update(fs.readFileSync(path)).digest("hex"));
      else if (name.endsWith(".sqlite")) seen.push(entry + "sqlite");
      else if ((info.mode & 0o400) === 0) seen.push(`${entry}${info.size} bytes`);
      else seen.push(entry + plain(fs.readFileSync(path, "utf8")));
    }
  };
  walk(root);
  return seen;
}

export type Mode = {
  veto?: "context" | "process";
  node?: string[];
  python?: string;
};

export function runTs(box: Box, request: unknown, { veto, node = [] }: Mode = {}): Run {
  const blocked = { ...box.env, AO_ALLOW_PYTHON: "0" };
  const env = veto === "context" ? blocked : box.env;
  const args = [...node, cli, "--rpc-worker"];
  const done = spawnSync(process.execPath, args, {
    cwd: box.cwd,
    env: veto === "process" ? blocked : box.env,
    input: frame({ ...box, env }, request),
    encoding: "utf8",
    timeout: 30_000,
  });
  return finished(box, done);
}

/** Runs many requests in one worker, each with its own paths, and gives its stderr and every reply. */
export function runAll(
  frames: readonly (readonly [Box, unknown])[],
  { veto, node = [], engine = "ts" }: { veto?: "process"; node?: string[]; engine?: string } = {},
): { stderr: string; replies: string[] } {
  const [file, args] =
    engine === "ts"
      ? [process.execPath, [...node, cli, "--rpc-worker"]]
      : ["python3", ["-I", bridge, "--serve"]];
  const { HOME, ...env } = frames[0]?.[0].env ?? {};
  const done = spawnSync(file, args, {
    env: { ...env, HOME, ...(veto === undefined ? {} : { AO_ALLOW_PYTHON: "0" }) },
    input: frames.map(([box, request]) => frame(box, request)).join(""),
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.ifError(done.error);
  assert.equal(done.status, 0, done.stderr);
  const replies = done.stdout.split("\n").slice(0, -1);
  assert.equal(replies.length, frames.length);
  return { stderr: done.stderr, replies };
}

export function runPython(box: Box, request: unknown, { python }: Mode = {}): Run {
  const start = python === undefined ? ["-I"] : ["-I", "-c", python];
  const done = spawnSync("python3", [...start, bridge, "--serve"], {
    cwd: box.cwd,
    env: box.env,
    input: frame(box, request),
    encoding: "utf8",
    timeout: 30_000,
  });
  return finished(box, done);
}

function frame({ cwd, env, umask = 0o077 }: Box, request: unknown): string {
  const text = typeof request === "string" ? request : JSON.stringify(request);
  return JSON.stringify({ cwd, env, umask }) + "\t" + text + "\n";
}

function finished(box: Box, done: SpawnSyncReturns<string>): Run {
  assert.ifError(done.error);
  const { status, stdout, stderr } = done;
  return { status, stdout, stderr, files: files(box.root) };
}

export const mutate = (id: unknown, command: string, argv: string[]): Request => ({
  jsonrpc: "2.0",
  ...(id === undefined ? {} : { id }),
  method: "mutate",
  params: { command, argv },
});
export const query = (id: number, command: string, ...argv: string[]): Request => ({
  ...mutate(id, command, argv),
  method: "query",
});
export const row = "--event friction --ref item-7 --note note --repo orchard".split(" ");
export const log = (id: unknown, ...flags: string[]): Request =>
  mutate(id, "log", [...row, "--now", "2026-12-31T10:00:00Z", ...flags]);

/** Every step that asks for a reply is refused, each with what to do about it. */
export function assertRefused(reply: string, ids: unknown[], label = ""): void {
  assert.deepEqual(
    (JSON.parse(reply) as Reply[]).map(({ id, error }) => [id, error?.code]),
    ids.map((id) => [id, -32000]),
    label,
  );
  assert.equal(reply.split("action: ").length - 1, ids.length, label);
}

/**
 * The batch changes nothing and takes no id: it is handed on whole, or refused whole when Python is
 * blocked. Without `prepare`, the box stays as the caller left it.
 */
export function assertBlocked(
  box: Box,
  prepare: Prepare | undefined,
  batch: unknown[],
  ids: unknown[],
  { veto = "context", ...mode }: Mode = {},
): void {
  const node = [...(mode.node ?? []), ...showIds];
  if (prepare !== undefined) reset(box, prepare);
  const before = [files(box.root), files(box.root, true)];
  const open = runTs(box, batch, { ...mode, node });
  assert.deepEqual(open, { status: 0, stdout: DEFER, stderr: "", files: before[0] });
  const blocked = runTs(box, batch, { ...mode, node, veto });
  assert.deepEqual({ ...blocked, stdout: "" }, { ...open, stdout: "" });
  assertRefused(blocked.stdout, ids);
  assert.deepEqual(files(box.root, true), before[1]);
}

/** The same for many batches, each in a box of its own: one worker for each way to run them. No call
 * that could write is made and no lock is tried, not even for a moment. */
export function assertAllBlocked(
  cases: readonly { name: string; box: Box; batch: readonly unknown[] }[],
): void {
  const before = cases.map(({ box }) => files(box.root, true));
  const frames = cases.map(({ box, batch }) => [box, batch] as const);
  const vetoed = ({ box, batch }: (typeof cases)[number]) =>
    [{ ...box, env: { ...box.env, AO_ALLOW_PYTHON: "0" } }, batch] as const;
  const node = [...showIds, ...showWrites];
  const open = runAll(frames, { node });
  for (const [at, { name }] of cases.entries()) assert.equal(open.replies[at] + "\n", DEFER, name);
  const refused = [runAll(cases.map(vetoed), { node }), runAll(frames, { node, veto: "process" })];
  for (const { replies } of refused)
    for (const [at, { name, batch }] of cases.entries()) {
      const ids = (batch as Request[]).flatMap(({ id }) => (id === undefined ? [] : [id]));
      assertRefused(replies[at] ?? "", ids, name);
    }
  assert.deepEqual(
    [open, ...refused].map(({ stderr }) => stderr),
    ["", "", ""],
  );
  for (const [at, { name, box }] of cases.entries())
    assert.deepEqual(files(box.root, true), before[at], name);
}

export const codes = ({ stdout }: Pick<Run, "stdout">): unknown[] =>
  (JSON.parse(stdout) as Reply[]).map(({ id, error }) => [id, error?.code]);

/** The same answer and files as Python, with Python allowed and with either variable against it. */
export function assertLikePython(box: Box, prepare: Prepare, batch: unknown, label: string): Run {
  reset(box, prepare);
  const python = runPython(box, batch);
  for (const veto of [undefined, "context", "process"] as const) {
    reset(box, prepare);
    const run = runTs(box, batch, veto === undefined ? {} : { veto });
    assert.deepEqual(run, python, `${label} ${veto ?? "open"}`);
  }
  return python;
}

export const nodeHook = (code: string): string[] => [
  "--import",
  "data:text/javascript," + encodeURIComponent(code),
];
/** Writes a line to stderr for each UUID that the process takes. */
export const showIds = nodeHook(`import crypto from "node:crypto";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const take = crypto.randomUUID;
const shown = () => (writeSync(2, "id\\n"), take());
crypto.randomUUID = shown;
globalThis.crypto.randomUUID = shown;
syncBuiltinESMExports();`);
/** Writes a line to stderr for each call that can make, change or remove a file, and each flock(1). */
const showWrites = nodeHook(`import child from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { O_CREAT, O_TRUNC } = fs.constants, { writeSync } = fs;
const spy = (on, name, seen = () => true) => {
  const real = on[name];
  on[name] = (...args) => {
    if (seen(...args)) writeSync(2, name + " " + args[0] + "\\n");
    return real(...args);
  };
};
// A judged row opens its ledger for appending, to see that it can, and writes nothing.
spy(fs, "openSync", (path, flags = "r") =>
  typeof flags === "string" ? flags !== "r" : (flags & (O_CREAT | O_TRUNC)) !== 0);
for (const name of ["mkdirSync", "writeFileSync", "renameSync", "rmSync", "unlinkSync"]) spy(fs, name);
// With -h it only says that it is there.
spy(child, "spawnSync", (file, args) => file.endsWith("flock") && args[0] !== "-h");
syncBuiltinESMExports();`);
export const pythonHook = (code: string): string => `import runpy, subprocess, sys, uuid
${code}
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;

/** Runs `script` once in both engines, when a row opens the ledger that an earlier one filled. */
export function atSecondRow({ ledger }: Box, script: string): Mode {
  const event = JSON.stringify([
    "/bin/sh",
    "-c",
    `test -s ${ledger} && ! test -e hits && echo hit >> hits || exit 0; ${script}`,
  ]);
  return {
    node: nodeHook(`import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const open = fs.openSync, [shell, ...args] = ${event};
fs.openSync = (path, ...rest) => {
  if (path === ${JSON.stringify(ledger)}) spawnSync(shell, args);
  return open(path, ...rest);
};
syncBuiltinESMExports();`),
    python: pythonHook(`def event(name, args):
    if name == "open" and args[0] == ${JSON.stringify(ledger)}:
        subprocess.run(${event})
sys.addaudithook(event)`),
  };
}
