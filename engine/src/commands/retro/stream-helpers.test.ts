// The sandbox of the `--release` and `--upstream` differentials: a configured host and its oracle.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { runRetroUpstream, type RetroCommandResult } from "./entry.ts";

const SKILL = join(import.meta.dirname, "../../../../skills/agent-orchestration");
export const ORACLE = join(SKILL, "scripts/orch.py");
const VERSION = pythonRegex(String.raw`version: *"([0-9.]+)"`).exec(
  readFileSync(join(SKILL, "SKILL.md"), "utf8"),
)?.[1];
const KEY = pythonRegex(String.raw`("idempotency_key": ?")[0-9a-f]{32}`, "g");
export const NOW = "2026-12-20T12:00:00-05:00";
export const LIVE = "2026-12-20T11:00:00-05:00";
const TRACKER = "https://github.com/team/demo/issues/12";
export const RELEASE = ["--repo", "demo", "--dispatch", "12", "--claim", "c-1", "--release"];
export const UPSTREAM =
  `--repo demo --claim c-1 --upstream ${TRACKER} --target-repo maintainers/sample`.split(" ");
export const ARCHIVE = "ledger.jsonl.archive-0000000000000001";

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
export const BOUND = lines(
  { ts: LIVE, event: "retro", phase: "start", repo: "demo", claim: "c-1" },
  { ts: LIVE, event: "filing", repo: "demo", claim: "c-1", ref: "g", issue: "#12" },
);
export type Segments = Record<string, string | Buffer>;
export type Box = {
  root: string;
  cfg: string;
  work: string;
  assetsPath: string;
  env: Record<string, string>;
};

/** One sandbox with assets, so both engines take the configured-host route. */
export function sandbox(segments: Segments): Box {
  const root = mkdtempSync(join(tmpdir(), "retro-stream-"));
  const cfg = join(root, "cfg");
  const work = join(root, "work");
  const state = join(root, "state/agent-orchestration");
  for (const dir of [cfg, work, state]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(state, "host-id"), "0123456789abcdef0123456789abcdef\n", { mode: 0o600 });
  const assetsPath = join(cfg, "assets.yaml");
  writeFileSync(assetsPath, "providers: []\n");
  for (const [name, content] of Object.entries(segments)) writeFileSync(join(cfg, name), content);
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

export const port = (box: Box, argv: string[]): RetroCommandResult =>
  runRetroUpstream("retro-check", [...argv, "--now", NOW], {
    cwd: box.work,
    assetsPath: box.assetsPath,
    env: box.env,
    skillVersion: VERSION,
  });
