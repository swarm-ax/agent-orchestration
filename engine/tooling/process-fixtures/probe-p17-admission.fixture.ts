import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";

import { pythonRegex } from "../../src/parity/regex.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";

const IDEMPOTENCY_KEY_RE = pythonRegex('"idempotency_key":"[0-9a-f]+"');
const SCRIPTS = resolve(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
const CLI = resolve(import.meta.dirname, "../../src/cli.ts");
const NATIVE_BIN = process.env.AO_TEST_NATIVE_BIN;

export const NOW = "2026-12-25T12:00:00Z";
export const NOW_EPOCH = Math.floor(Date.parse(NOW) / 1000);
export const RESET = "2026-12-25T16:00:00+00:00";
export const EMPTY = "version: 1\nproviders:\n";
export const CLAUDE_POOL = EMPTY + "  - id: claude\n";
export const MIXED_POOL =
  CLAUDE_POOL + "  - id: work\n    status: exhausted\n    exhausted_until: 2026-12-24T00:00:00Z\n";
export const EXPIRED_FAST =
  "preferences:\n  approved_fast: [{target: work, until: 2026-12-24T12:00:00Z}]\n";
export const FOLLOWUPS = "followups:\n  - {kind: review, ref: work, needs: any}\n";
export const READ_ADVISORY =
  "advisory: restore read access to the ledger and rerun probe --capabilities";
export const BASE = ["--assets", "assets.yaml", "--ledger", "ledger.jsonl", "--now", NOW];
export const QUARANTINE_LEDGER =
  Array.from({ length: 12 }, () =>
    JSON.stringify({
      event: "dispatch-check",
      ts: "2026-12-25T10:00:00Z",
      harness: "h",
      provider: "work",
      result: "mismatch",
      mismatches: ["effort"],
    }),
  ).join("\n") + "\n";

export type Runner = "python" | "node" | "native";
type CacheFile = { mode: number; body: unknown };
export type SelectionCaches = { active: CacheFile | undefined; archives: CacheFile | undefined };
export type RunOut = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  calls: (string | null)[];
  assets: { text: string; mode: number } | undefined;
  ledgerLines: string[] | undefined;
  usageCaches: Record<string, CacheFile>;
  selectionCaches: SelectionCaches;
};
export type CaseSetup = {
  assets?: string;
  ledger?: string | Buffer | undefined;
  files?: Record<string, string | Buffer>;
  claudeCreds?: string;
  claudeUsagePct?: number;
  usageCache?: { fetched_at: number; backoff_until: number; used_percent?: number };
  usageCacheRaw?: string;
  env?: Record<string, string | undefined>;
  args: readonly string[];
};

const PY_DRIVER = `
import io, json, os, pathlib, sys, urllib.request
sys.path.insert(0, sys.argv[1])
import orch
calls_file = pathlib.Path(os.environ["AO_TEST_CALLS"])
assets_path = pathlib.Path(os.environ["AO_TEST_ASSETS"])
pct = float(os.environ.get("AO_TEST_PCT", "42"))
reset = os.environ["AO_TEST_RESET"]
class Resp(io.BytesIO):
    def __enter__(self): return self
    def __exit__(self, *a): pass
def fake_urlopen(req, timeout=15):
    snap = assets_path.read_text("utf-8") if assets_path.exists() else None
    with calls_file.open("a", encoding="utf-8") as f:
        f.write(json.dumps(snap) + "\\n")
    body = json.dumps({"five_hour": {"utilization": pct, "resets_at": reset}}).encode("utf-8")
    return Resp(body)
urllib.request.urlopen = fake_urlopen
sys.exit(orch.main(["probe", *sys.argv[2:]]))
`;

function fakeCurlScript(callsFile: string, assetsFile: string, pct: number): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const snap = fs.existsSync(${JSON.stringify(assetsFile)})
  ? fs.readFileSync(${JSON.stringify(assetsFile)}, "utf8")
  : null;
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(snap) + "\\n");
const args = process.argv.slice(2);
const wIdx = args.indexOf("-w");
const writeOut = args[wIdx + 1];
const [before, after] = writeOut.split("%{http_code} %{header_json}");
const body = JSON.stringify({
  five_hour: { utilization: ${String(pct)}, resets_at: ${JSON.stringify(RESET)} },
});
process.stdout.write(body + before + "200 {}" + after);
`;
}

const claudeKey = (accountDir: string): string =>
  createHash("sha256").update(accountDir).digest("hex").slice(0, 16);

const claudeCachePath = (cacheDir: string, accountDir: string): string =>
  join(cacheDir, `claude-${claudeKey(accountDir)}.json`);

function normalizeRows(rows: unknown): unknown {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row: unknown): unknown => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return row;
    const copy = { ...(row as Record<string, unknown>) };
    if (typeof copy["idempotency_key"] === "string") copy["idempotency_key"] = "<K>";
    return copy;
  });
}

function normalizeCacheEntry(entry: unknown): unknown {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
  const rec = entry as Record<string, unknown>;
  return {
    line_count: rec["line_count"],
    strict_invalid: rec["strict_invalid"] ?? false,
    rows: normalizeRows(rec["rows"]),
  };
}

function readSelectionCacheFile(path: string, root: string): CacheFile | undefined {
  if (!existsSync(path)) return undefined;
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const archives = raw["archives"];
  const normalizedArchives =
    archives !== null && typeof archives === "object" && !Array.isArray(archives)
      ? Object.fromEntries(
          Object.entries(archives as Record<string, unknown>)
            .map(([k, v]) => [k.replaceAll(root, "<ROOT>"), normalizeCacheEntry(v)] as const)
            .sort(([a], [b]) => a.localeCompare(b)),
        )
      : archives;
  return {
    mode: lstatSync(path).mode & 0o777,
    body: {
      version: raw["version"],
      ...("active" in raw ? { active: normalizeCacheEntry(raw["active"]) } : {}),
      ...("archives" in raw ? { archives: normalizedArchives } : {}),
    },
  };
}

function readUsageCaches(cacheDir: string, claudeDir: string): Record<string, CacheFile> {
  if (!existsSync(cacheDir)) return {};
  const ownName = `claude-${claudeKey(claudeDir)}.json`;
  const out: Record<string, CacheFile> = {};
  for (const name of readdirSync(cacheDir).sort()) {
    const full = join(cacheDir, name);
    const label = name === ownName ? "claude-<acct>.json" : name;
    out[label] = {
      mode: lstatSync(full).mode & 0o777,
      body: JSON.parse(readFileSync(full, "utf8")) as unknown,
    };
  }
  return out;
}

export type PreparedFixture = {
  bin: string;
  assetsFile: string;
  ledgerFile: string;
  callsFile: string;
  claudeDir: string;
  pct: number;
};

export function prepareFixture(root: string, cfg: CaseSetup): PreparedFixture {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const assetsFile = join(root, "assets.yaml");
  const ledgerFile = join(root, "ledger.jsonl");
  const callsFile = join(root, "calls.jsonl");
  if (cfg.assets !== undefined) writeFileSync(assetsFile, cfg.assets, { mode: 0o600 });
  if (cfg.ledger !== undefined) writeFileSync(ledgerFile, cfg.ledger, { mode: 0o600 });
  for (const [rel, body] of Object.entries(cfg.files ?? {})) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, { mode: 0o600 });
  }
  const claudeDir = join(root, cfg.claudeCreds ?? ".claude");
  if (cfg.claudeCreds !== undefined) {
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, ".credentials.json"), '{"accessToken":"fixture-token"}', {
      mode: 0o600,
    });
  }
  if (cfg.usageCacheRaw !== undefined) {
    const cacheDir = join(root, "usage-cache");
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(claudeCachePath(cacheDir, claudeDir), cfg.usageCacheRaw, { mode: 0o600 });
  } else if (cfg.usageCache !== undefined) {
    const cacheDir = join(root, "usage-cache");
    mkdirSync(cacheDir, { recursive: true });
    const used = cfg.usageCache.used_percent;
    const result =
      used === undefined
        ? undefined
        : {
            used_percent: used,
            window: "5h",
            resets_at: RESET,
            windows: [{ window: "5h", used_percent: used, resets_at: RESET }],
          };
    writeFileSync(
      claudeCachePath(cacheDir, claudeDir),
      JSON.stringify({
        ...(result === undefined ? {} : { result }),
        fetched_at: cfg.usageCache.fetched_at,
        backoff_until: cfg.usageCache.backoff_until,
      }),
      { mode: 0o600 },
    );
  }
  const pct = cfg.claudeUsagePct ?? 42;
  const curlPath = join(bin, "curl");
  writeFileSync(curlPath, fakeCurlScript(callsFile, assetsFile, pct), { mode: 0o755 });
  chmodSync(curlPath, 0o755);
  return { bin, assetsFile, ledgerFile, callsFile, claudeDir, pct };
}

function buildCaseEnv(
  root: string,
  runner: Runner,
  cache: "0" | "1",
  fx: ReturnType<typeof prepareFixture>,
  overrides: CaseSetup["env"],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: root,
    TMPDIR: root,
    CODEX_HOME: join(root, ".codex"),
    CLAUDE_CONFIG_DIR: fx.claudeDir,
    AGENT_ORCHESTRATION_ASSETS: fx.assetsFile,
    AGENT_ORCHESTRATION_HARNESS: "t3",
    PATH: `${fx.bin}:/usr/bin:/bin`,
    TZ: "UTC",
    LC_ALL: "C.UTF-8",
    AO_HOST_ID: "p17-admission",
    AO_LEDGER_CACHE: cache,
    AO_NO_DAEMON: "1",
    AO_OFFLINE: "1",
    ...(runner === "python"
      ? {
          AO_ENGINE: "python",
          AO_NATIVE: "0",
          AO_REQUIRE_ENGINE_SANDBOX: "1",
          AO_TEST_CALLS: fx.callsFile,
          AO_TEST_ASSETS: fx.assetsFile,
          AO_TEST_PCT: String(fx.pct),
          AO_TEST_RESET: RESET,
        }
      : { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }),
  };
  for (const [k, v] of Object.entries(overrides ?? {})) {
    if (v === undefined) delete env[k];
    else env[k] = v.replaceAll("<ROOT>", root);
  }
  return env;
}

export function runInRoot(
  root: string,
  runner: Runner,
  cache: "0" | "1",
  cfg: CaseSetup,
  fx: ReturnType<typeof prepareFixture>,
): RunOut {
  const env = buildCaseEnv(root, runner, cache, fx, cfg.env);
  const opts = { cwd: root, env, encoding: "utf8" as const, timeout: PROCESS_HANG_TIMEOUT_MS };
  const res =
    runner === "python"
      ? spawnSync("python3", ["-I", "-B", "-c", PY_DRIVER, SCRIPTS, ...cfg.args], opts)
      : runner === "native" && NATIVE_BIN !== undefined
        ? spawnSync(NATIVE_BIN, ["probe", ...cfg.args], opts)
        : spawnSync(process.execPath, [CLI, "probe", ...cfg.args], opts);
  assert.ifError(res.error);
  const norm = (s: string) => s.replaceAll(root, "<ROOT>");
  const calls = existsSync(fx.callsFile)
    ? readFileSync(fx.callsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string | null)
    : [];
  const assets = existsSync(fx.assetsFile)
    ? {
        text: norm(readFileSync(fx.assetsFile, "utf8")),
        mode: lstatSync(fx.assetsFile).mode & 0o777,
      }
    : undefined;
  const ledgerLines =
    existsSync(fx.ledgerFile) && typeof cfg.ledger !== "object"
      ? readFileSync(fx.ledgerFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => line.replace(IDEMPOTENCY_KEY_RE, '"idempotency_key":"<K>"'))
      : undefined;
  return {
    exitCode: res.status,
    stdout: norm(res.stdout),
    stderr: norm(res.stderr),
    calls,
    assets,
    ledgerLines,
    usageCaches: readUsageCaches(join(root, "usage-cache"), fx.claudeDir),
    selectionCaches: {
      active: readSelectionCacheFile(fx.ledgerFile + ".selection-cache.json", root),
      archives: readSelectionCacheFile(fx.ledgerFile + ".archives.selection-cache.json", root),
    },
  };
}

export function runCase(t: TestContext, runner: Runner, cache: "0" | "1", cfg: CaseSetup): RunOut {
  const root = mkdtempSync(join(tmpdir(), `ao-p17-${runner}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return runInRoot(root, runner, cache, cfg, prepareFixture(root, cfg));
}

export function resolveRunners(bin: string | undefined): readonly Runner[] {
  if (bin === undefined || bin === "") return ["node"];
  assert.ok(existsSync(bin), `AO_TEST_NATIVE_BIN points to a non-existent path: ${bin}`);
  return ["node", "native"];
}

export const runners = (): readonly Runner[] => resolveRunners(NATIVE_BIN);

export function assertSelectionCachesEqual(
  got: SelectionCaches,
  expected: SelectionCaches,
  label: string,
): void {
  assert.deepEqual(got.active, expected.active, `${label} active selection cache`);
  assert.deepEqual(got.archives, expected.archives, `${label} archive selection cache`);
}

export function assertParity(
  t: TestContext,
  label: string,
  cfg: CaseSetup,
  caches: readonly ("0" | "1")[] = ["0", "1"],
  { compareSelectionCacheOnColdOne = false }: { compareSelectionCacheOnColdOne?: boolean } = {},
): void {
  for (const cache of caches) {
    const py = runCase(t, "python", cache, cfg);
    for (const runner of runners()) {
      const got = runCase(t, runner, cache, cfg);
      const tag = `${label}/${runner}/cache=${cache}`;
      assert.equal(got.exitCode, py.exitCode, `${tag}: ${got.stderr}`);
      assert.equal(got.stdout, py.stdout, `${tag} stdout`);
      assert.equal(got.stderr, py.stderr, `${tag} stderr`);
      assert.deepEqual(got.calls, py.calls, `${tag} sampler snapshots`);
      assert.deepEqual(got.assets, py.assets, `${tag} assets`);
      assert.deepEqual(got.ledgerLines, py.ledgerLines, `${tag} ledger`);
      assert.deepEqual(got.usageCaches, py.usageCaches, `${tag} usage caches`);
      if (cache === "0" || compareSelectionCacheOnColdOne) {
        assertSelectionCachesEqual(got.selectionCaches, py.selectionCaches, tag);
      } else {
        // Non-fresh cold cache is a read-only consumer in TS (matching probe-evidence-cache.process.test.ts).
        assertSelectionCachesEqual(
          got.selectionCaches,
          { active: undefined, archives: undefined },
          tag,
        );
      }
    }
  }
}
