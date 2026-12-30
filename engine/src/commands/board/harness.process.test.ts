import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runBoard, runSnapshot, runTick, type BoardCommandResult, type BoardEnv } from "./entry.ts";

// Differential parity: every case runs the real orch.py in a throwaway HOME and the TS port on an
// identical second sandbox. `handled` cases must match stdout, stderr, exit code and the whole
// tree (names, kinds, modes, bytes, link targets) byte for byte, and read-only cases must leave it
// untouched; `defer` cases must hand over to Python without writing or leaking a descriptor.
const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };

export type Command = "board" | "tick" | "snapshot";
export type Case = {
  name: string;
  command: Command;
  args: string[];
  /** Files below the working directory. */
  files?: Record<string, string>;
  /** Files below HOME (the assets directory unless `assetsAt` or `defaultAssets` says otherwise). */
  home?: Record<string, string>;
  /** Symbolic links below the working directory: path -> target. */
  links?: Record<string, string>;
  /** Symbolic links below HOME: path -> target. */
  homeLinks?: Record<string, string>;
  /** FIFOs below the working directory. */
  fifos?: string[];
  /** Empty directories below the working directory. */
  dirs?: string[];
  /** Modes applied to working-directory files after they are laid out. */
  chmods?: Record<string, number>;
  /** Empty directories below HOME. */
  homeDirs?: string[];
  /** FIFOs below HOME. */
  homeFifos?: string[];
  /** Modes applied to files and folders below HOME after they are laid out. */
  homeChmods?: Record<string, number>;
  /** Caller environment on top of PATH, HOME and LANG for both runs; `undefined` removes a variable. */
  vars?: Record<string, string | undefined>;
  /** The case reads the wall clock: the stamp it writes differs by the clock, so only its form is compared. */
  clock?: boolean;
  /** Fix the mtime for Markdown files in these fixtures. */
  planMtime?: number;
  randomIds?: boolean;
  /** The case writes files: the port and the oracle must leave the same tree. */
  mutates?: boolean;
  /** Process umask for both runs. */
  umask?: number;
  /** Use `~/.config/agent-orchestration/assets.yaml` (no `AGENT_ORCHESTRATION_ASSETS`). */
  defaultAssets?: boolean;
  /** assets.yaml location relative to the sandbox root (default `home/assets.yaml`). */
  assetsAt?: string;
  defers?: boolean;
  /** The guard a deferral must name, where an engine without the change also defers. */
  reason?: string;
};

const make =
  (command: Command, label: string) =>
  (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
    name: `${label} ${name}`,
    command,
    args,
    ...extra,
  });
export const board = make("board", "board");
export const tick = make("tick", "tick");
export const snap = make("snapshot", "snapshot");

export const emptyThreads = '{"threads": []}\n';
export const emptyPage = '{"threads":[],"nextCursor":null,"total":0}';
export const pad = (text: string, size: number): string => text + " ".repeat(size);
export const longId = "x".repeat(200);

const contents = (path: string): string => {
  try {
    return readFileSync(path).toString("latin1");
  } catch {
    return "unreadable";
  }
};

/** A lock database records the SQLite version that wrote it, so only its kind is compared. */
const lockDb = (path: string): string => {
  const bytes = contents(path);
  return bytes.startsWith("SQLite format 3") ? "lock database" : bytes;
};

const MARK = '"observed_at": "';
const STAMP = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{6})?[+-][0-9]{2}:[0-9]{2}\Z`,
);

/** Each wall-clock stamp in `text` must be recent and well formed; it is replaced by `<now>`. */
function dated(text: string, firstSecond: number, finishedAt: number): string {
  const start = text.indexOf(MARK);
  if (start < 0) return text;
  const from = start + MARK.length;
  const end = text.indexOf('"', from);
  const stamp = text.slice(from, end);
  assert.ok(STAMP.test(stamp), `odd stamp ${stamp}`);
  const ms = Date.parse(stamp);
  assert.ok(ms >= firstSecond && ms <= finishedAt, `stamp outside command execution: ${stamp}`);
  return text.slice(0, from) + "<now>" + dated(text.slice(end), firstSecond, finishedAt);
}

const RANDOM_ID = pythonRegex(String.raw`\b[0-9a-f]{32}\b`, "g");

function anonymous(found: Record<string, string>, spec: Case): Record<string, string> {
  if (spec.randomIds !== true) return found;
  return Object.fromEntries(
    Object.entries(found).map(([key, text]) => [key, text.replaceAll(RANDOM_ID, "<id>")]),
  );
}

/** The stamps a wall-clock run wrote must be recent and well formed; the trees then compare without them. */
function undated(
  found: Record<string, string>,
  spec: Case,
  startedAt: number,
  finishedAt: number,
): Record<string, string> {
  if (spec.clock !== true) return found;
  return Object.fromEntries(
    Object.entries(found).map(([key, text]) => [
      key,
      dated(text, Math.floor(startedAt / 1000) * 1000, finishedAt),
    ]),
  );
}

/** Every entry below `dir`: kind, mode, bytes or link target, so a stray write cannot go unnoticed. */
function tree(dir: string, base = dir): Record<string, string> {
  const found: Record<string, string> = {};
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    found[dir.slice(base.length) + "/"] = "unreadable";
  }
  for (const name of names) {
    // Python's derived ledger read cache; the port writes none.
    if (name.endsWith(".backlog-cache.json")) continue;
    const path = join(dir, name);
    const info = lstatSync(path);
    const key = path.slice(base.length);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      found[key] = "dir:" + mode;
      Object.assign(found, tree(path, base));
    } else if (info.isSymbolicLink()) found[key] = "link:" + readlinkSync(path);
    else if (info.isFile())
      found[key] =
        `file:${mode}:` + (name.endsWith(".lock.sqlite") ? lockDb(path) : contents(path));
    else found[key] = "special";
  }
  return found;
}

function lay(dir: string, files: Record<string, string>, planMtime?: number): void {
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    if (planMtime !== undefined && name.endsWith(".md")) utimesSync(path, planMtime, planMtime);
  }
}

function link(dir: string, links: Record<string, string>): void {
  for (const [name, target] of Object.entries(links)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    symlinkSync(target, join(dir, name));
  }
}

type Sandbox = { root: string; env: BoardEnv; assets: string; work: string };

function build(spec: Case): Sandbox {
  const sandbox = mkdtempSync(join(tmpdir(), "board-parity-"));
  const home = join(sandbox, "home");
  const work = join(sandbox, "work");
  mkdirSync(home);
  mkdirSync(work);
  for (const dir of spec.homeDirs ?? []) mkdirSync(join(home, dir), { recursive: true });
  lay(home, spec.home ?? {}, spec.planMtime);
  lay(work, spec.files ?? {}, spec.planMtime);
  for (const dir of spec.dirs ?? []) mkdirSync(join(work, dir), { recursive: true });
  link(home, spec.homeLinks ?? {});
  link(work, spec.links ?? {});
  for (const fifo of spec.fifos ?? [])
    assert.equal(spawnSync("mkfifo", [join(work, fifo)]).status, 0);
  for (const fifo of spec.homeFifos ?? [])
    assert.equal(spawnSync("mkfifo", [join(home, fifo)]).status, 0);
  for (const [name, mode] of Object.entries(spec.chmods ?? {})) chmodSync(join(work, name), mode);
  for (const [name, mode] of Object.entries(spec.homeChmods ?? {}))
    chmodSync(join(home, name), mode);
  const assets =
    spec.defaultAssets === true
      ? join(home, ".config/agent-orchestration/assets.yaml")
      : join(sandbox, spec.assetsAt ?? "home/assets.yaml");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, ".local/state"),
    XDG_CONFIG_HOME: join(home, ".config"),
    LANG: "C.UTF-8",
    TZ: process.env.TZ,
    ...spec.vars,
  };
  return { root: sandbox, env: { cwd: work, assetsPath: assets, home, env }, assets, work };
}

const openFiles = (): number => readdirSync("/proc/self/fd").length;

/** A case may take away a folder's modes; give them back so the sandbox can be removed. */
function release(dir: string): void {
  try {
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir))
      if (lstatSync(join(dir, name)).isDirectory()) release(join(dir, name));
  } catch {
    // Already gone or never a folder.
  }
}

function port(spec: Case, env: BoardEnv): BoardCommandResult {
  const run = { board: runBoard, tick: runTick, snapshot: runSnapshot }[spec.command];
  return guardDefer([spec.command, ...spec.args], () => run(spec.args, env));
}

function oracleRun(spec: Case, box: Sandbox) {
  return spawnSync(orch.file, [...orch.lead, spec.command, ...spec.args], {
    cwd: box.work,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...box.env.env,
      ...(spec.defaultAssets === true ? {} : { AGENT_ORCHESTRATION_ASSETS: box.assets }),
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
    },
  });
}

/** One differential case: the port on one sandbox, the oracle on an identical one. */
function check(spec: Case): void {
  const mine = build(spec);
  const theirs = build(spec);
  const mask = spec.umask === undefined ? undefined : process.umask(spec.umask);
  try {
    const before = tree(mine.root);
    const descriptors = openFiles();
    const portStarted = Date.now();
    const actual = port(spec, mine.env);
    const portFinished = Date.now();
    assert.equal(openFiles(), descriptors, "the port must close every descriptor");
    if (spec.defers === true) {
      assert.equal(actual.status, "defer", spec.name);
      if (spec.reason !== undefined) assert.equal(Reflect.get(actual, "reason"), spec.reason);
      assert.deepEqual(tree(mine.root), before, "a deferral must not write");
      return;
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    const oracleStarted = Date.now();
    const expected = oracleRun(spec, theirs);
    const oracleFinished = Date.now();
    // Recovery commands name the plan by its absolute path, which differs by sandbox.
    assert.equal(
      actual.stdout.replaceAll(mine.root, "<root>"),
      expected.stdout.replaceAll(theirs.root, "<root>"),
    );
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.exitCode, expected.status);
    assert.deepEqual(
      anonymous(undated(tree(mine.root), spec, portStarted, portFinished), spec),
      anonymous(undated(tree(theirs.root), spec, oracleStarted, oracleFinished), spec),
      "the port and the oracle disagree on disk",
    );
    if (spec.mutates === true) assert.notDeepEqual(tree(mine.root), before, "nothing was written");
    else assert.deepEqual(tree(mine.root), before, "a read-only case must not write");
  } finally {
    if (mask !== undefined) process.umask(mask);
    release(mine.root);
    release(theirs.root);
    rmSync(mine.root, { recursive: true, force: true });
    rmSync(theirs.root, { recursive: true, force: true });
  }
}

export async function runCases(cases: readonly Case[]): Promise<void> {
  for (const spec of cases) await test(spec.name, () => check(spec));
}
