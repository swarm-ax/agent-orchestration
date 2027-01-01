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

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { runRetroUpstream } from "./entry.ts";

// Differential parity: every case builds two identical sandboxes, runs the TypeScript handler in
// one and the real orch.py in the other, and compares exit code, stdout, stderr and the whole
// file tree (type, mode, bytes). `defer` cases must hand over to Python without touching disk.
export const root = new URL("../../../../", import.meta.url).pathname;
const oracle = process.env.ORCH_BIN ?? "";
export const orch =
  oracle !== ""
    ? { file: oracle, lead: [] as string[] }
    : { file: "python3", lead: [join(root, "skills/agent-orchestration/scripts/orch.py")] };
export const asRoot = process.getuid?.() === 0;

export type Box = {
  top: string;
  work: string;
  adir: string;
  assets: string;
  env: Record<string, string>;
};
export type Case = {
  name: string;
  args: string[];
  /** `ledger.jsonl` text (or bytes), possibly built from the clock. */
  ledger?: string | Buffer | (() => string);
  /** Other files below the assets directory. */
  home?: Record<string, string>;
  /** Files below the working directory. */
  files?: Record<string, string>;
  /** Symbolic links: path -> target. */
  links?: { home?: Record<string, string>; work?: Record<string, string> };
  env?: Record<string, string>;
  /** `AGENT_ORCHESTRATION_ASSETS` below the sandbox root. */
  assetsEnv?: string;
  emptyAssetsDir?: boolean;
  workName?: string;
  /** Reach HOME through a symbolic link, as a macOS /tmp does. */
  linkedHome?: boolean;
  umask?: number;
  prepare?: (box: Box) => void;
  defers?: boolean;
  /** A specific guard must reject the fixture. */
  deferReason?: string;
  /** Initialize the lock before installing the fixture's files and sidecars. */
  retroLock?: true;
  /** Skip when running as root (permission bits do not bind root). */
  needsUser?: boolean;
  skillVersion?: string;
  deferredOracle?: { exitCode: number; stdout: string };
};

export const T0 = "2026-12-21T10:00:00+00:00";
export const NOW = ["--now", "2026-12-21T11:00:00+00:00"];
export const TRACKER = "https://github.com/team/demo-app/issues/12";
export const TARGET = "maintainers/sample-skill";
export const OWNED = `https://github.com/${TARGET}/issues/42`;
export const rows = (...items: object[]): string =>
  items.map((item) => JSON.stringify(item) + "\n").join("");
export const start = (extra: object = {}): object => ({
  event: "retro",
  phase: "start",
  repo: "demo-app",
  ts: T0,
  claim: "c1",
  ...extra,
});
export const filing = (extra: object = {}): object => ({
  event: "filing",
  repo: "demo-app",
  ts: T0,
  claim: "c1",
  ref: "group",
  issue: "#12",
  ...extra,
});
export const BOUND = rows(start(), filing());
export const retro = (...rest: string[]): string[] => ["retro-check", ...rest];
export const via = (...rest: string[]): string[] =>
  retro(
    "--repo",
    "demo-app",
    "--claim",
    "c1",
    "--upstream",
    TRACKER,
    "--target-repo",
    TARGET,
    ...rest,
  );
export const timed = (...rest: string[]): string[] => via(...NOW, ...rest);
export const c = (name: string, args: string[], extra: Partial<Case> = {}): Case => ({
  name,
  args,
  ...extra,
});
export const later = { defers: true };
export const live = { assetsEnv: "elsewhere/assets.yaml" };
export const tracked = (ledger: string, extra: Partial<Case> = {}): Partial<Case> => ({
  ledger,
  ...extra,
});

function bytesOf(path: string): string {
  try {
    return readFileSync(path).toString("latin1");
  } catch {
    return "unreadable";
  }
}

/** A lock database records the SQLite version that wrote it, so only its kind is compared. */
function lockDb(path: string): string {
  const bytes = bytesOf(path);
  return bytes.startsWith("SQLite format 3") ? "lock database" : bytes;
}

export type Snapshot = Record<string, string>;

/** Every entry below `dir` with its type, mode and bytes, so a stray write or a mode drift shows. */
export function snapshot(dir: string, into: Snapshot = {}, base = dir): Snapshot {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const key = path.slice(base.length);
    const info = lstatSync(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) into[key] = `link ${readlinkSync(path).replace(base, "")}`;
    else if (info.isDirectory()) {
      into[key] = `dir ${mode}`;
      if ((info.mode & 0o500) === 0o500) snapshot(path, into, base);
    } else if (info.isFile())
      into[key] = `file ${mode} ${name.endsWith(".lock.sqlite") ? lockDb(path) : bytesOf(path)}`;
    else into[key] = `special ${mode}`;
  }
  return into;
}

function populate(spec: Case, adir: string, work: string): void {
  const ledger = typeof spec.ledger === "function" ? spec.ledger() : spec.ledger;
  const wanted = spec.emptyAssetsDir === true || spec.home !== undefined || spec.retroLock === true;
  if (wanted || spec.links?.home !== undefined || ledger !== undefined)
    mkdirSync(adir, { recursive: true });
  if (spec.retroLock === true) holdLockDb(join(adir, "ledger.jsonl.retro.lock.sqlite")).release();
  for (const [base, files] of [
    [adir, spec.home ?? {}],
    [work, spec.files ?? {}],
  ] as const)
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(base, name)), { recursive: true });
      writeFileSync(join(base, name), text);
    }
  if (ledger !== undefined) writeFileSync(join(adir, "ledger.jsonl"), ledger);
  for (const [base, links] of [
    [adir, spec.links?.home],
    [work, spec.links?.work],
  ] as const)
    for (const [name, target] of Object.entries(links ?? {})) symlinkSync(target, join(base, name));
}

export function build(spec: Case): Box {
  const top = mkdtempSync(join(tmpdir(), "retro-upstream-"));
  const real = join(top, "home");
  mkdirSync(real, { mode: 0o700 });
  const home = spec.linkedHome === true ? join(top, "linked") : real;
  if (spec.linkedHome === true) symlinkSync(real, home);
  const work = join(top, spec.workName ?? "work");
  mkdirSync(work);
  const override = spec.assetsEnv === undefined ? undefined : join(top, spec.assetsEnv);
  const adir =
    override === undefined ? join(real, ".config", "agent-orchestration") : dirname(override);
  populate(spec, adir, work);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, ...spec.env };
  if (override !== undefined) env.AGENT_ORCHESTRATION_ASSETS = override;
  const shown = spec.linkedHome === true ? join(home, ".config", "agent-orchestration") : adir;
  const box = { top, work, adir, assets: override ?? join(shown, "assets.yaml"), env };
  spec.prepare?.(box);
  return box;
}

export function seedRetroLock(box: Box, dir = box.adir): void {
  mkdirSync(dir, { recursive: true });
  holdLockDb(join(dir, "ledger.jsonl.retro.lock.sqlite")).release();
}

export const unlock = (box: Box): void => {
  for (const path of [
    box.adir,
    join(box.adir, "ledger.jsonl"),
    join(box.adir, "ledger.jsonl.retro.lock.sqlite"),
  ])
    try {
      chmodSync(path, lstatSync(path).isDirectory() ? 0o700 : 0o600);
    } catch {
      // not there
    }
};

export function fdCount(): number {
  return readdirSync("/proc/self/fd").length;
}

const baseMask = process.umask(0);
process.umask(baseMask);

function oracleResult(spec: Case, box: Box) {
  const run = spawnSync(orch.file, [...orch.lead, ...spec.args], {
    cwd: box.work,
    env: { ...box.env, _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(run.error, undefined);
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

export async function register(cases: readonly Case[]): Promise<void> {
  for (const spec of cases) {
    const label = `${spec.defers === true ? "defers" : "matches"}: ${spec.args[0]} ${spec.name}`;
    await test(label, () => {
      if (spec.needsUser === true && asRoot) return;
      process.umask(spec.umask ?? baseMask);
      const [mine, real] = [build(spec), build(spec)];
      try {
        const before = snapshot(mine.top);
        const fds = fdCount();
        const [command = "", ...argv] = spec.args;
        const result = guardDefer(spec.args, () =>
          runRetroUpstream(command, argv, {
            cwd: mine.work,
            assetsPath: mine.assets,
            env: mine.env,
            skillVersion: spec.skillVersion,
          }),
        );
        assert.equal(fdCount(), fds, "the handler leaked a descriptor");
        if (spec.defers === true) {
          assert.equal(result.status, "defer", JSON.stringify(result));
          if (spec.deferReason !== undefined) assert.equal(result.reason, spec.deferReason);
          assert.deepEqual(snapshot(mine.top), before, "a deferral wrote to the sandbox");
          if (spec.deferredOracle !== undefined)
            assert.deepEqual(oracleResult(spec, real), { ...spec.deferredOracle, stderr: "" });
          return;
        }
        assert.equal(result.status, "handled", JSON.stringify(result));
        assert.deepEqual(
          { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr },
          oracleResult(spec, real),
        );
        assert.deepEqual(snapshot(mine.top), snapshot(real.top), "the file trees differ");
      } finally {
        process.umask(baseMask);
        for (const box of [mine, real]) {
          unlock(box);
          rmSync(box.top, { recursive: true, force: true });
        }
      }
    });
  }
}
