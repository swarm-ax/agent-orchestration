import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { tryLoadAssetsMap } from "../../src/host/discovery-guard.ts";
import { buildDiscoveryCache, writeDiscoveryCache } from "../../src/host/discovery.ts";
import { prepareBridgeArgv } from "../../src/slice-router/bridge-discovery.ts";
import { invocation } from "../../src/slice-router/wire-root.ts";
import { resetWrite } from "../../src/slice-router/wrote.ts";
import { runOrchPython, type OrchRun } from "../python-oracle-worker.ts";
import { testCliEntry } from "../test-cli-entry.ts";
export const jsonLine = (row: Record<string, unknown>): string => `${JSON.stringify(row)}\n`;
export const provenRound = (
  at: number,
  num = 7,
  runId = `run-${at}0`,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  event: "review-round",
  ts: `2026-03-01T1${at}:00:00+00:00`,
  repo: "orchard",
  ref: `github.com/acme/orchard#${num}`,
  run_id: runId,
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "acme/orchard",
    kind: "pr",
    item_id: String(num),
    proof: { fetch: "github.com/acme/orchard" },
  },
  round: at + 1,
  outcome: "findings",
  ...extra,
});

type RoutingEnv = import("../../src/commands-routing/entry.ts").RoutingEnv;
export type Box = { root: string; work: string; ledger: string; env: RoutingEnv };
export function createBox(setup: { rawLedger: string }): Box {
  const root = mkdtempSync(join(tmpdir(), "select-journal-"));
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work, { recursive: true });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(
    assetsPath,
    "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n",
  );
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(ledger, setup.rawLedger);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_NO_DAEMON: "1",
    AO_HOST_ID: "test-host",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "https://github.com/acme/orchard.git"],
  ]) {
    const result = spawnSync("git", args, { cwd: work, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  return { root, work, ledger, env: { cwd: work, assetsPath, repoRoot: work, env } };
}

export function fixture(run: (box: Box, cache: string) => void, capped = false): void {
  const rawLedger = capped ? [0, 1, 2].map((i) => jsonLine(provenRound(i))).join("") : "";
  const b = createBox({ rawLedger });
  try {
    const cache = join(b.root, "store", "nested", "cache.json");
    b.env.env = {
      ...b.env.env,
      T3CODE_THREAD_ID: "journal",
      AO_DISCOVERY_FILE: cache,
      TZ: process.env.TZ,
    };
    writeDiscoveryCache(
      cache,
      buildDiscoveryCache({
        harness: "t3",
        source: "file",
        assets: tryLoadAssetsMap(b.env.env, b.work, b.env.assetsPath),
        providers: [
          { id: "claude", can_run_child: true, models: ["claude-opus-5-5", "claude-sonnet-5-5"] },
          { id: "codex", can_run_child: true, models: ["gpt-6-2-sol"] },
        ],
      }),
    );
    resetWrite();
    run(b, cache);
  } finally {
    rmSync(b.root, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function selectHost(
  b: Box,
  args: string[],
  lead: readonly string[],
  vars = b.env.env,
): RoutingEnv {
  const { env, globalHarness, harnessArgv } = invocation([...lead, "select", ...args], vars);
  return { ...b.env, env, globalHarness, harnessArgv };
}

export function selectCli(b: Box, args: string[], lead: readonly string[]) {
  const result = spawnSync(process.execPath, [testCliEntry(), ...lead, "select", ...args], {
    encoding: "utf8",
    cwd: b.work,
    timeout: 30000,
    env: { ...b.env.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
  });
  assert.ifError(result.error);
  return result;
}

export function pythonSelect(
  b: Box,
  args: string[],
  bridge = false,
  lead: readonly string[] = [],
): OrchRun {
  const command = [...lead, "select", ...args];
  const prepared = bridge ? prepareBridgeArgv(command, { env: b.env.env, cwd: b.work }) : undefined;
  if (prepared) assert.equal(prepared.status, "run");
  const r = runOrchPython(prepared?.argv ?? command, {
    cwd: b.work,
    env: { ...b.env.env, _AO_HANDED_OFF: "1" },
    timeoutMs: 60_000,
  });
  assert.ifError(r.error);
  return r;
}

export type Answer = { exit: number | null; stdout: string; stderr: string; rows: unknown[] };
/** What a call answered and appended to `start`; the ledger goes back to `start`. */
export function taken(b: Box, start: string, r: Omit<Answer, "rows">): Answer {
  const text = readFileSync(b.ledger, "utf8");
  assert.ok(text.startsWith(start), text);
  writeFileSync(b.ledger, start);
  const lines = text.slice(start.length).split("\n");
  assert.equal(lines.pop(), "", "the last row has no final newline");
  const rows = lines.map((line) => {
    const { ts, idempotency_key, ...row } = JSON.parse(line) as Record<string, unknown>;
    assert.equal(typeof ts, "string", line);
    assert.equal(typeof idempotency_key, "string", line);
    return row;
  });
  return { exit: r.exit, stdout: r.stdout, stderr: r.stderr, rows };
}

/** Takes the follow-up and the pending gate of a quota hold back, so the next call starts alike. */
export function withdrawHold(b: Box): void {
  const [text = ""] = readFileSync(b.env.assetsPath, "utf8").split("followups:\n");
  const lines = text.split("\n").filter((line) => !line.startsWith("updated:"));
  writeFileSync(b.env.assetsPath, lines.join("\n"));
  rmSync(b.ledger + ".gates.json", { force: true });
}
