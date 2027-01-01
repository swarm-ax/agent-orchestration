import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runRetroUpstream, type RetroCommandResult } from "../../src/commands/retro/entry.ts";
import { holdLockDb } from "../../src/commands/shared/lock-db.ts";
import { pythonRegex } from "../../src/parity/regex.ts";
import { comparableFile, tree as hostTree } from "../../src/slice-router/host-shape/tree.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";

const SKILL = join(import.meta.dirname, "../../../skills/agent-orchestration");
const ORACLE = join(SKILL, "scripts/orch.py");
const VERSION = pythonRegex(String.raw`version: *"([0-9.]+)"`).exec(
  readFileSync(join(SKILL, "SKILL.md"), "utf8"),
)?.[1];
const KEY = pythonRegex(String.raw`("idempotency_key": ?")[0-9a-f]{32}`, "g");
const NOW = "2026-12-20T12:00:00-05:00";
export const LIVE = "2026-12-20T11:00:00-05:00";
export const RELEASE = ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"];
export const ARCHIVE = "ledger.jsonl.archive-0000000000000001";
export const LOCK = "ledger.jsonl.retro.lock.sqlite";

export const lines = (...rows: object[]): string =>
  rows.map((row) => JSON.stringify(row) + "\n").join("");
export const HELD = lines({
  ts: LIVE,
  event: "dispatch",
  repo: "demo",
  ref: "12",
  claim: "c-1",
  reservation_state: "reserved",
  expires_at: "2026-12-20T13:00:00-05:00",
});
export type Segments = Record<string, string | Buffer>;
export type Box = {
  root: string;
  cfg: string;
  work: string;
  assetsPath: string;
  env: Record<string, string>;
};

/**
 * One sandbox with assets, so both engines take the configured-host route. `locked`: with the retro
 * lock that the dispatch of any reservation leaves behind.
 */
export function sandbox(segments: Segments, locked = true): Box {
  const root = mkdtempSync(join(tmpdir(), "retro-stream-"));
  const cfg = join(root, "cfg");
  const work = join(root, "work");
  const state = join(root, "state/agent-orchestration");
  for (const dir of [cfg, work, state]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
  const assetsPath = join(cfg, "assets.yaml");
  writeFileSync(assetsPath, "providers: []\n");
  for (const [name, content] of Object.entries(segments)) writeFileSync(join(cfg, name), content);
  if (locked) holdLockDb(join(cfg, LOCK)).release();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: root,
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, ".config"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    _AO_HANDED_OFF: "1",
    ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  };
  return { root, cfg, work, assetsPath, env };
}

/** Every ledger segment, with the writer's random key masked. */
export const segmentsOf = (cfg: string): string[] =>
  readdirSync(cfg)
    .filter((name) => name === "ledger.jsonl" || name.startsWith("ledger.jsonl.archive-"))
    .sort()
    .map((name) => readFileSync(join(cfg, name), "latin1").replaceAll(KEY, "$1<key>"));

/** Every file beside the ledger with its bytes. */
export const tree = (cfg: string): [string, string][] =>
  readdirSync(cfg)
    .sort()
    .map((name) => [name, readFileSync(join(cfg, name), "latin1")]);

export const port = (box: Box, argv: string[]): RetroCommandResult =>
  runRetroUpstream("retro-check", [...argv, "--now", NOW], {
    cwd: box.work,
    assetsPath: box.assetsPath,
    env: box.env,
    skillVersion: VERSION,
  });

/** `orch.py retro-check` over `box`, at the same clock. */
export function python(
  box: Box,
  argv: string[],
  now = NOW,
): { exitCode: number | null; stdout: string; stderr: string } {
  const run = spawnSync("python3", [ORACLE, "retro-check", ...argv, "--now", now], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

export function compared(box: Box): ReturnType<typeof hostTree> {
  const ran = { start: 0, end: 0, input: "" };
  return Object.fromEntries(
    Object.entries(hostTree(box.root)).map(([path, text]) => [
      path,
      comparableFile(path, text, ran).replaceAll(KEY, "$1<key>"),
    ]),
  );
}
