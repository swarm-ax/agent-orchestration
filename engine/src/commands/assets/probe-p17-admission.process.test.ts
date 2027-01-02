import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { parseYaml } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";

const IDEMPOTENCY_KEY_RE = pythonRegex('"idempotency_key":"[0-9a-f]+"');

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const CLI = resolve(import.meta.dirname, "../../cli.ts");
const NATIVE_BIN = process.env.AO_TEST_NATIVE_BIN;
const NOW = "2026-12-25T12:00:00Z";
const NOW_EPOCH = Math.floor(Date.parse(NOW) / 1000);
const RESET = "2026-12-25T16:00:00+00:00";
const EMPTY = "version: 1\nproviders:\n";
const CLAUDE_POOL = EMPTY + "  - id: claude\n";
const MIXED_POOL =
  CLAUDE_POOL + "  - id: work\n    status: exhausted\n    exhausted_until: 2026-12-24T00:00:00Z\n";
const EXPIRED_FAST =
  "preferences:\n  approved_fast: [{target: work, until: 2026-12-24T12:00:00Z}]\n";
const FOLLOWUPS = "followups:\n  - {kind: review, ref: work, needs: any}\n";
const QUARANTINE_LEDGER =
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

type Runner = "python" | "node" | "native";
type RunOut = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  calls: (string | null)[];
  assets: { text: string; mode: number } | undefined;
  ledgerLines: string[] | undefined;
};

type CaseSetup = {
  assets?: string;
  ledger?: string;
  files?: Record<string, string>;
  claudeCreds?: string;
  claudeUsagePct?: number;
  usageCache?: { fetched_at: number; backoff_until: number; used_percent?: number };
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

function claudeCachePath(cacheDir: string, accountDir: string): string {
  const key = createHash("sha256").update(accountDir).digest("hex").slice(0, 16);
  return join(cacheDir, `claude-${key}.json`);
}

function prepareFixture(
  root: string,
  cfg: CaseSetup,
): {
  bin: string;
  assetsFile: string;
  ledgerFile: string;
  callsFile: string;
  claudeDir: string;
  pct: number;
} {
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
  if (cfg.usageCache !== undefined) {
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

function runCase(t: TestContext, runner: Runner, cache: "0" | "1", cfg: CaseSetup): RunOut {
  const root = mkdtempSync(join(tmpdir(), `ao-p17-${runner}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fx = prepareFixture(root, cfg);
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
  const ledgerLines = existsSync(fx.ledgerFile)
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
  };
}

function runners(): readonly Runner[] {
  return NATIVE_BIN !== undefined && existsSync(NATIVE_BIN) ? ["node", "native"] : ["node"];
}

function assertParity(
  t: TestContext,
  label: string,
  cfg: CaseSetup,
  caches: readonly ("0" | "1")[] = ["0", "1"],
) {
  for (const cache of caches) {
    const py = runCase(t, "python", cache, cfg);
    for (const runner of runners()) {
      const got = runCase(t, runner, cache, cfg);
      assert.equal(got.exitCode, py.exitCode, `${label}/${runner}/cache=${cache}: ${got.stderr}`);
      assert.equal(got.stdout, py.stdout, `${label}/${runner}/cache=${cache} stdout`);
      assert.equal(got.stderr, py.stderr, `${label}/${runner}/cache=${cache} stderr`);
      assert.equal(got.calls.length, py.calls.length, `${label}/${runner}/cache=${cache} calls`);
      if (runner === "node") {
        assert.deepEqual(
          got.calls,
          py.calls,
          `${label}/${runner}/cache=${cache} sampler snapshots`,
        );
        assert.deepEqual(got.assets, py.assets, `${label}/${runner}/cache=${cache} assets`);
      } else {
        for (let i = 0; i < py.calls.length; i++)
          assert.deepEqual(
            got.calls[i] === null ? null : parseYaml(got.calls[i] ?? ""),
            py.calls[i] === null ? null : parseYaml(py.calls[i] ?? ""),
            `${label}/${runner}/cache=${cache} sampler snapshot ${i}`,
          );
        assert.equal(got.assets?.mode, py.assets?.mode, `${label}/${runner}/cache=${cache} mode`);
        assert.deepEqual(
          got.assets === undefined ? undefined : parseYaml(got.assets.text),
          py.assets === undefined ? undefined : parseYaml(py.assets.text),
          `${label}/${runner}/cache=${cache} assets yaml`,
        );
      }
      assert.deepEqual(got.ledgerLines, py.ledgerLines, `${label}/${runner}/cache=${cache} ledger`);
    }
  }
}

const BASE = ["--assets", "assets.yaml", "--ledger", "ledger.jsonl", "--now", NOW];

void test("configured-cap, clear-cap, and target-cap match Python across cache modes", (t) => {
  assertParity(t, "configured-cap", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    args: [...BASE, "--capabilities"],
  });
  assertParity(t, "clear-cap", {
    assets: MIXED_POOL + EXPIRED_FAST + FOLLOWUPS,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    args: [...BASE, "--capabilities"],
  });
  assertParity(t, "target-cap", {
    assets: MIXED_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    args: [...BASE, "--provider", "claude", "--capabilities"],
  });
});

void test("fresh-cap bypasses usage cache hit while fresh-cap-429 still honors backoff_until", (t) => {
  assertParity(t, "fresh-cap", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    claudeUsagePct: 51,
    usageCache: { fetched_at: NOW_EPOCH - 10, backoff_until: 0, used_percent: 12 },
    args: [...BASE, "--available", "claude:m,work:m", "--fresh", "--capabilities"],
  });
  const py429 = runCase(t, "python", "0", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    usageCache: { fetched_at: NOW_EPOCH - 10, backoff_until: NOW_EPOCH + 180, used_percent: 12 },
    args: [...BASE, "--available", "claude:m,work:m", "--fresh", "--capabilities"],
  });
  assert.equal(py429.calls.length, 0);
  assert.ok(py429.stdout.includes("HTTP 429, backing off until 12:03Z"), py429.stdout);
  assertParity(t, "fresh-cap-429", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    usageCache: { fetched_at: NOW_EPOCH - 10, backoff_until: NOW_EPOCH + 180, used_percent: 12 },
    args: [...BASE, "--available", "claude:m,work:m", "--fresh", "--capabilities"],
  });
});

void test("init-cap seeds defaults and missing-cap probes without creating assets or history", (t) => {
  const rollout = JSON.stringify({
    timestamp: NOW,
    payload: {
      type: "token_count",
      rate_limits: { primary: { used_percent: 30, window_minutes: 300, resets_at: RESET } },
    },
  });
  assertParity(t, "init-cap-empty", {
    ledger: "",
    args: [...BASE, "--init", "--capabilities"],
  });
  assertParity(t, "init-cap-seeded", {
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    files: { ".codex/sessions/2026/12/25/rollout-1.jsonl": `${rollout}\n` },
    args: [...BASE, "--init", "--capabilities"],
  });
  assertParity(t, "missing-cap", {
    ledger: QUARANTINE_LEDGER,
    args: [...BASE, "--capabilities"],
  });
  const missingOut = runCase(t, "node", "0", {
    ledger: QUARANTINE_LEDGER,
    args: [...BASE, "--capabilities"],
  });
  assert.equal(missingOut.exitCode, 0);
  assert.equal(missingOut.assets, undefined);
  assert.ok(
    missingOut.stdout.includes(
      "[note] no assets file at assets.yaml: probing with defaults without saving (pass --init to create it)",
    ),
    missingOut.stdout,
  );
  assert.equal(missingOut.ledgerLines?.length, 12);
});

void test("cap-catalog-thresholds, cap-env-overrides, and cap-public-sampler match Python", (t) => {
  assertParity(t, "cap-catalog-thresholds-low", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    claudeUsagePct: 60,
    files: { "custom-catalog.yaml": "models: []\n" },
    args: [
      ...BASE,
      "--catalog",
      "custom-catalog.yaml",
      "--low-threshold",
      "50",
      "--exhausted-threshold",
      "90",
      "--capabilities",
    ],
  });
  assertParity(t, "cap-catalog-thresholds-exhausted", {
    assets: CLAUDE_POOL,
    ledger: QUARANTINE_LEDGER,
    claudeCreds: ".claude",
    claudeUsagePct: 92,
    files: { "custom-catalog.yaml": "models: []\n" },
    args: [
      ...BASE,
      "--catalog",
      "custom-catalog.yaml",
      "--low-threshold",
      "50",
      "--exhausted-threshold",
      "90",
      "--capabilities",
    ],
  });
  const rollout = JSON.stringify({
    timestamp: NOW,
    payload: {
      type: "token_count",
      rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_at: RESET } },
    },
  });
  assertParity(t, "cap-env-overrides", {
    assets: CLAUDE_POOL + "  - id: codex\n",
    ledger: QUARANTINE_LEDGER,
    claudeCreds: "alt-claude",
    files: { "alt-codex/sessions/2026/12/25/rollout-1.jsonl": `${rollout}\n` },
    env: {
      CODEX_HOME: "<ROOT>/alt-codex",
      CLAUDE_CONFIG_DIR: "<ROOT>/alt-claude",
      TZ: "America/New_York",
      AGENT_ORCHESTRATION_HARNESS: "t3",
    },
    args: [
      "--assets",
      "assets.yaml",
      "--ledger",
      "ledger.jsonl",
      "--now",
      "2026-12-25T07:00:00",
      "--capabilities",
    ],
  });
  // Public CLI with no injected samplers uses the real Claude transport (not localSamplers stub defer).
  for (const cache of ["0", "1"] as const) {
    for (const runner of runners()) {
      const out = runCase(t, runner, cache, {
        assets: CLAUDE_POOL,
        ledger: QUARANTINE_LEDGER,
        claudeCreds: ".claude",
        args: [...BASE, "--capabilities"],
      });
      assert.equal(out.exitCode, 0, `${runner}/${cache}: ${out.stderr}`);
      assert.equal(out.calls.length, 1);
      assert.ok(out.stdout.includes("h/work effort quarantined"), out.stdout);
      assert.equal(out.assets?.text.includes("used_percent: 42"), true);
    }
  }
});

void test("cap-idempotency-key still defers with zero side effects (P18 guard preserved)", (t) => {
  for (const runner of runners()) {
    const out = runCase(t, runner, "0", {
      assets: CLAUDE_POOL,
      ledger: QUARANTINE_LEDGER,
      claudeCreds: ".claude",
      args: [...BASE, "--capabilities", "--idempotency-key", "test-key"],
    });
    assert.equal(out.exitCode, 1, `${runner}: ${out.stdout}${out.stderr}`);
    assert.ok(out.stderr.includes("probe --idempotency-key needs Python"), out.stderr);
    assert.deepEqual(out.calls, []);
    assert.equal(out.assets?.text, CLAUDE_POOL);
    assert.equal(out.ledgerLines?.length, 12);
  }
});
