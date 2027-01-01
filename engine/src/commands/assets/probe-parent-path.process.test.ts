// CLI differentials for `..` in the paths `probe` reads: Python against the engine alone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "../../parity/regex.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const CLI = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const NOW = "2026-12-25T12:00:00+00:00";
const IDEMPOTENCY = pythonRegex('"idempotency_key": ?"[a-f0-9]{32}"', "g");
const ASSETS = "version: 1\nproviders:\n  - id: codex\n";
const SESSION =
  JSON.stringify({
    timestamp: NOW,
    payload: {
      type: "token_count",
      rate_limits: {
        primary: { used_percent: 99, window_minutes: 300, resets_at: "2026-12-25T15:00:00+00:00" },
      },
    },
  }) + "\n";

type Setup = {
  args: readonly string[];
  assets?: string;
  env?: Record<string, string>;
  prepare?: (home: string) => void;
};

function tree(home: string): (readonly [string, string])[] {
  return fs
    .readdirSync(home, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(home, name);
      if (!fs.statSync(path).isFile()) return [name, "folder"] as const;
      if (name.endsWith(".sqlite")) return [name, "lock"] as const;
      return [name, fs.readFileSync(path, "utf8").replace(IDEMPOTENCY, "ID")] as const;
    });
}

/** The caller works in `h/work`; its assets and Codex account sit one level up. */
function run(t: TestContext, engine: "python" | "ts", setup: Setup) {
  const home = fs.mkdtempSync(join(tmpdir(), "ao-probe-parent-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const files = {
    "work/note": "",
    "cfg/assets.yaml": setup.assets ?? ASSETS,
    "account/sessions/2026/12/25/rollout-one.jsonl": SESSION,
  };
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(home, name)), { recursive: true });
    fs.writeFileSync(join(home, name), body, { mode: 0o600 });
  }
  setup.prepare?.(home);
  const before = tree(home);
  const python = engine === "python";
  const args = [python ? ORCH : CLI, "probe", ...setup.args, "--now", NOW];
  const out = spawnSync(python ? "python3" : process.execPath, args, {
    cwd: join(home, "work"),
    encoding: "utf8",
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin",
      TMPDIR: home,
      TZ: "UTC",
      LC_ALL: "C.UTF-8",
      T3CODE_THREAD_ID: "fixture",
      CODEX_HOME: "../account",
      AO_HOST_ID: "probe-test",
      AO_LEDGER_CACHE: "0",
      PYTHONDONTWRITEBYTECODE: "1",
      ...(python
        ? { AO_ENGINE: "python", AO_NATIVE: "0", AO_OFFLINE: "1" }
        : { AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }),
      ...setup.env,
    },
  });
  assert.ifError(out.error);
  const clean = (text: string): string => text.replaceAll(home, "<D>");
  return {
    before,
    result: {
      exitCode: out.status,
      stdout: clean(out.stdout),
      stderr: clean(out.stderr),
      files: tree(home).map(([name, body]) => [name, clean(body)]),
    },
  };
}

function same(t: TestContext, setup: Setup, exitCode: number) {
  const python = run(t, "python", setup).result;
  // With nothing to write, native `--capabilities` takes no lock; Python leaves an empty lock file.
  if (setup.args.includes("--capabilities"))
    python.files = python.files.filter(([name]) => name !== "cfg/assets.yaml.lock.sqlite");
  assert.deepEqual(run(t, "ts", setup).result, python);
  assert.equal(python.exitCode, exitCode, python.stdout + python.stderr);
  return python;
}

const SAMPLE = ["--assets", "../cfg/assets.yaml", "--provider", "codex"];

void test("a parent assets path and Codex home sample the account and save beside the assets", (t) => {
  const { stdout, files } = same(t, { args: SAMPLE }, 4);
  assert.ok(stdout.includes("codex"), stdout);
  assert.ok(files.some(([name]) => name === "cfg/ledger.jsonl"));
});

void test("a parent ledger path receives the quota sample", (t) => {
  const { files } = same(t, { args: [...SAMPLE, "--ledger", "../cfg/../quota.jsonl"] }, 4);
  assert.ok(files.some(([name]) => name === "quota.jsonl"));
});

void test("the assets variable and a pool's Codex home accept parent segments", (t) => {
  same(
    t,
    {
      args: ["--provider", "codex"],
      assets: ASSETS + "    probe: {kind: codex, codex_home: ../work/../account}\n",
      env: { AGENT_ORCHESTRATION_ASSETS: "../work/../cfg/assets.yaml", CODEX_HOME: "none" },
    },
    4,
  );
});

void test("init creates assets through a parent path", (t) => {
  const { files } = same(t, { args: ["--init", "--assets", "../new.yaml"] }, 4);
  assert.ok(files.some(([name]) => name === "new.yaml"));
});

void test("a missing file behind a parent path is probed without saving", (t) => {
  const { stdout } = same(t, { args: ["--assets", "../none.yaml", "--provider", "codex"] }, 4);
  assert.ok(stdout.includes("no assets file at ../none.yaml"), stdout);
});

void test("capability evidence reads assets, ledger and Codex home through parent paths", (t) => {
  const rows = Array.from({ length: 12 }, (_, index) => ({
    event: index % 3 === 0 ? "dispatch-check" : "failure",
    ts: "2026-12-25T10:00:00Z",
    harness: "h",
    ...(index % 3 === 0
      ? { provider: "pool-a", result: "mismatch", mismatches: ["effort"] }
      : { provider_instance: "pool-a", field: "effort" }),
  }));
  const { stdout } = same(
    t,
    {
      args: ["--capabilities", "--assets", "../cfg/assets.yaml", "--ledger", "../rows.jsonl"],
      assets: "version: 1\nproviders:\n",
      env: { CLAUDE_CONFIG_DIR: "../work/.." },
      prepare: (home) =>
        fs.writeFileSync(
          join(home, "rows.jsonl"),
          rows.map((row) => JSON.stringify(row) + "\n").join(""),
        ),
    },
    0,
  );
  assert.ok(stdout.includes("pool-a"), stdout);
});

// The OS follows the link before `..`, while Python's ledger path drops both segments.
void test("a parent segment after a link or a missing folder defers without writing", (t) => {
  const prepare = (home: string): void => {
    fs.mkdirSync(join(home, "far/cfg"), { recursive: true });
    fs.mkdirSync(join(home, "far/deep"));
    fs.writeFileSync(join(home, "far/cfg/assets.yaml"), ASSETS);
    fs.symlinkSync("../far/deep", join(home, "work/link"));
  };
  for (const path of [
    "link/../cfg/assets.yaml",
    "missing/../../cfg/assets.yaml",
    "missing/deep/../assets.yaml",
  ])
    for (const args of [["--init"], ["--provider", "codex"], ["--capabilities"]]) {
      const { before, result } = run(t, "ts", { args: [...args, "--assets", path], prepare });
      assert.equal(result.exitCode, 1, path);
      assert.equal(result.stdout, "", path);
      assert.ok(result.stderr.includes("is not ported to the engine"), result.stderr);
      assert.deepEqual(result.files, before, path);
    }
});
