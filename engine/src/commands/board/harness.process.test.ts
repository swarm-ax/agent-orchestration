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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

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
  /** The case writes files: the port and the oracle must leave the same tree. */
  mutates?: boolean;
  /** Process umask for both runs. */
  umask?: number;
  /** Use `~/.config/agent-orchestration/assets.yaml` (no `AGENT_ORCHESTRATION_ASSETS`). */
  defaultAssets?: boolean;
  /** assets.yaml location relative to the sandbox root (default `home/assets.yaml`). */
  assetsAt?: string;
  defers?: boolean;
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

/** Every entry below `dir`: kind, mode, bytes or link target, so a stray write cannot go unnoticed. */
function tree(dir: string, base = dir): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = lstatSync(path);
    const key = path.slice(base.length);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isDirectory()) {
      found[key] = "dir:" + mode;
      Object.assign(found, tree(path, base));
    } else if (info.isSymbolicLink()) found[key] = "link:" + readlinkSync(path);
    else if (info.isFile()) found[key] = `file:${mode}:` + contents(path);
    else found[key] = "special";
  }
  return found;
}

function lay(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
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
  lay(home, spec.home ?? {});
  lay(work, spec.files ?? {});
  for (const dir of spec.dirs ?? []) mkdirSync(join(work, dir), { recursive: true });
  for (const [name, mode] of Object.entries(spec.chmods ?? {})) chmodSync(join(work, name), mode);
  link(home, spec.homeLinks ?? {});
  link(work, spec.links ?? {});
  for (const fifo of spec.fifos ?? [])
    assert.equal(spawnSync("mkfifo", [join(work, fifo)]).status, 0);
  const assets =
    spec.defaultAssets === true
      ? join(home, ".config/agent-orchestration/assets.yaml")
      : join(sandbox, spec.assetsAt ?? "home/assets.yaml");
  return { root: sandbox, env: { cwd: work, assetsPath: assets, home }, assets, work };
}

const openFiles = (): number => readdirSync("/proc/self/fd").length;

function port(spec: Case, env: BoardEnv): BoardCommandResult {
  const run = { board: runBoard, tick: runTick, snapshot: runSnapshot }[spec.command];
  return run(spec.args, env);
}

function oracleRun(spec: Case, box: Sandbox) {
  return spawnSync(orch.file, [...orch.lead, spec.command, ...spec.args], {
    cwd: box.work,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      HOME: join(box.root, "home"),
      ...(spec.defaultAssets === true ? {} : { AGENT_ORCHESTRATION_ASSETS: box.assets }),
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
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
    const actual = port(spec, mine.env);
    assert.equal(openFiles(), descriptors, "the port must close every descriptor");
    if (spec.defers === true) {
      assert.equal(actual.status, "defer", spec.name);
      assert.deepEqual(tree(mine.root), before, "a deferral must not write");
      return;
    }
    assert.equal(actual.status, "handled", JSON.stringify(actual));
    const expected = oracleRun(spec, theirs);
    assert.equal(actual.stdout, expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.exitCode, expected.status);
    assert.deepEqual(
      tree(mine.root),
      tree(theirs.root),
      "the port and the oracle disagree on disk",
    );
    if (spec.mutates === true) assert.notDeepEqual(tree(mine.root), before, "nothing was written");
    else assert.deepEqual(tree(mine.root), before, "a read-only case must not write");
  } finally {
    if (mask !== undefined) process.umask(mask);
    rmSync(mine.root, { recursive: true, force: true });
    rmSync(theirs.root, { recursive: true, force: true });
  }
}

export async function runCases(cases: readonly Case[]): Promise<void> {
  for (const spec of cases) await test(spec.name, () => check(spec));
}
