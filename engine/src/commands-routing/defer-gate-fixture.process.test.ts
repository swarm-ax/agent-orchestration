// Differential parity of plain `defer` gate verdict against real `orch.py`.
// Every test runs in a fresh temporary HOME/XDG_STATE_HOME; deferred calls write nothing.
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runDefer, type RoutingEnv, type RoutingResult } from "./entry.ts";

const root = join(import.meta.dirname, "../../..");
export const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
export const NOW = "2026-12-25T12:00:00+00:00";
export const KNOWN = "claude:claude-opus-5-5,codex:gpt-6-2-sol";
export const PAIR_CLAUDE = "claude:claude-opus-5-5";
export const PAIR_CODEX = "codex:gpt-6-2-sol";
export const PAIR_SONNET = "claude:claude-sonnet-5-5";
export const WORKER = ["--complexity", "standard", "--risk", "low"];
const HEX_32 = pythonRegex(String.raw`^[0-9a-f]{32}\Z`);
export const ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
export const LOCAL =
  "models:\n  - id: local-quartz\n    name: Local Quartz\n    family: fixture\n    context_window: 100000\n    cost: cheap\n    rating: estimated\n    scores: {low: 42.0, medium: 51.2, high: 62.0}\n";

type Row = Record<string, unknown>;
export type Case = {
  name: string;
  args: readonly string[];
  assets?: string | null;
  files?: Record<string, string>;
  home?: Record<string, string>;
  env?: Record<string, string>;
  rows?: readonly Row[];
  defers?: boolean;
  pythonSays?: string;
  compareFiles?: boolean;
  exit?: number;
  withNow?: boolean;
  withAssetsFlag?: boolean;
  withLedgerFlag?: boolean;
  steps?: readonly { args: readonly string[]; exit?: number }[];
};

function writeFiles(base: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(base, rel)), { recursive: true });
    writeFileSync(join(base, rel), body);
  }
}
function normalizeRow(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "idempotency_key") {
      assert.ok(HEX_32.test(String(v)));
      continue;
    }
    if (k === "host_id") {
      assert.equal(typeof v, "string");
      assert.notEqual(v, "");
      continue;
    }
    out[k] = v;
  }
  return out;
}
export const readLedger = (p: string): Row[] =>
  !existsSync(p) || readFileSync(p, "utf8") === ""
    ? []
    : readFileSync(p, "utf8")
        .trimEnd()
        .split("\n")
        .map((l) => normalizeRow(JSON.parse(l) as Row));
export const readGates = (ledger: string): Record<string, unknown> | null =>
  existsSync(`${ledger}.gates.json`)
    ? (JSON.parse(readFileSync(`${ledger}.gates.json`, "utf8")) as Record<string, unknown>)
    : null;

type Box = Record<"base" | "home" | "xdg" | "work" | "assetsPath" | "ledgerPath", string>;

export function makeSandbox(spec: Pick<Case, "assets" | "files" | "home" | "rows">): Box {
  const base = mkdtempSync(join(tmpdir(), "defer-gate-"));
  const [home, xdg, work] = [join(base, "home"), join(base, "state"), join(base, "work")];
  const assetsDir = join(home, ".config/agent-orchestration");
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(xdg, { recursive: true });
  mkdirSync(work, { recursive: true });
  const [assetsPath, ledgerPath] = [
    join(assetsDir, "assets.yaml"),
    join(assetsDir, "ledger.jsonl"),
  ];
  if (spec.assets !== null) writeFileSync(assetsPath, spec.assets ?? ASSETS);
  if (spec.rows !== undefined)
    writeFileSync(
      ledgerPath,
      spec.rows.length === 0 ? "" : `${spec.rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
  writeFiles(assetsDir, spec.home ?? {});
  writeFiles(work, spec.files ?? {});
  return { base, home, xdg, work, assetsPath, ledgerPath };
}
export const runPy = (
  box: Box,
  args: readonly string[],
  extra: Record<string, string> = {},
): SpawnSyncReturns<string> =>
  spawnSync("python3", [orch, "defer", ...args], {
    cwd: box.work,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      XDG_STATE_HOME: box.xdg,
      AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
      AO_HOST_ID: "test-host",
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      ...extra,
    },
  });
export function runTs(
  box: Box,
  args: readonly string[],
  extra: Record<string, string> = {},
): RoutingResult {
  const env: RoutingEnv = {
    cwd: box.work,
    assetsPath: box.assetsPath,
    repoRoot: box.work,
    env: {
      PATH: process.env.PATH,
      HOME: box.home,
      XDG_STATE_HOME: box.xdg,
      AGENT_ORCHESTRATION_ASSETS: box.assetsPath,
      AO_HOST_ID: "test-host",
      LANG: "C.UTF-8",
      ...extra,
    },
  };
  resetWrite();
  try {
    const res = runDefer(args, env);
    if (res.kind === "defer") assert.equal(writeGuard(["defer", ...args]), undefined);
    return res;
  } finally {
    resetWrite();
  }
}
