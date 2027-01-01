import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
import { runDispatchCheck } from "./entry.ts";

const root = new URL("../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const cli = join(root, "engine/src/cli.ts");
const NOW = "2026-03-02T12:00:00+00:00";
const assets = `version: 1
preferences:
  pay_per_use: never
providers:
  - id: claude
    models: [claude-opus-5-5]
`;

type SandboxOptions = {
  homeFiles?: Record<string, string>;
  workFiles?: Record<string, string>;
};

const IDEMPOTENCY_KEY = pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g");

function normalizeLedger(text: string): string {
  return text.replaceAll(IDEMPOTENCY_KEY, '"idempotency_key":"<key>"');
}

function tree(dir: string): [string, string][] {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter(
      (name) =>
        !name.split("/").includes(".git") &&
        !name.startsWith(".local/state/agent-orchestration/engine-calls"),
    )
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const isFile = statSync(path, { throwIfNoEntry: false })?.isFile() === true;
      if (!isFile) return [name, "/"];
      if (name.endsWith(".lock.sqlite")) return [name, "<sqlite>"];
      const text = readFileSync(path, "latin1");
      return [name, name === "ledger.jsonl" ? normalizeLedger(text) : text];
    });
}

function makeSandbox(options: SandboxOptions = {}) {
  const base = realpathSync(mkdtempSync("/tmp/dispatch-direct-flags-"));
  const home = join(base, "home");
  const work = join(base, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  for (const [name, text] of Object.entries({
    "assets.yaml": assets,
    ".local/state/agent-orchestration/host-id": "11111111111111111111111111111111\n",
    ...options.homeFiles,
  })) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  for (const [name, text] of Object.entries(options.workFiles ?? {})) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), text);
  }
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_LEDGER_CACHE: "0",
    _AO_HANDED_OFF: "1",
  };
  assert.equal(spawnSync("git", ["init", "-q", work], { env }).status, 0);
  assert.equal(
    spawnSync("git", ["-C", work, "remote", "add", "origin", "https://github.com/o/r.git"], {
      env,
    }).status,
    0,
  );
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
  return {
    home,
    work,
    env,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function formatResult(result: ReturnType<typeof runDispatchCheck>) {
  assert.equal(result.status, "handled", `expected handled, got ${JSON.stringify(result)}`);
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function assertMatchesPython(
  args: (work: string) => string[],
  options: SandboxOptions = {},
): number {
  const pyBox = makeSandbox(options);
  const tsBox = makeSandbox(options);
  try {
    const py = spawnSync("python3", [orch, "dispatch-check", ...args(pyBox.work)], {
      cwd: pyBox.work,
      encoding: "utf8",
      input: "",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: { ...pyBox.env, AO_ENGINE: "python", AO_ALLOW_PYTHON: "1" },
    });
    const tsRaw = runDispatchCheck(args(tsBox.work), {
      cwd: tsBox.work,
      repoRoot: tsBox.work,
      assetsPath: join(tsBox.home, "assets.yaml"),
      env: { ...tsBox.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    });
    const ts = formatResult(tsRaw);
    assert.equal(ts.exitCode, py.status, `exitCode mismatch:\nPY: ${py.stdout}\nTS: ${ts.stdout}`);
    assert.equal(ts.stdout, py.stdout, "stdout mismatch");
    assert.equal(ts.stderr, py.stderr, "stderr mismatch");
    assert.deepEqual(tree(tsBox.home), tree(pyBox.home), "home tree mismatch");
    return ts.exitCode;
  } finally {
    pyBox.cleanup();
    tsBox.cleanup();
  }
}

function assertDefers(args: (work: string) => string[], options: SandboxOptions = {}): void {
  const tsBox = makeSandbox(options);
  try {
    const before = tree(tsBox.home);
    const tsRaw = runDispatchCheck(args(tsBox.work), {
      cwd: tsBox.work,
      repoRoot: tsBox.work,
      assetsPath: join(tsBox.home, "assets.yaml"),
      env: { ...tsBox.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    });
    assert.equal(tsRaw.status, "defer", `expected defer, got ${JSON.stringify(tsRaw)}`);
    assert.deepEqual(tree(tsBox.home), before, "defer must not write to home");
  } finally {
    tsBox.cleanup();
  }
}

const liveArgs =
  (over: Record<string, string | undefined> = {}) =>
  (work: string): string[] => {
    const values: Record<string, string | undefined> = {
      "--harness": "t3",
      "--ref": "github.com/o/r#42",
      "--repo-dir": work,
      "--role": "implementer",
      "--complexity": "standard",
      "--risk": "low",
      "--expected": "claude:claude-opus-5-5@high",
      "--provider": "claude",
      "--model": "claude-opus-5-5",
      "--effort": "high",
      "--service-tier": "default",
      "--worker-run": "run-123",
      "--now": NOW,
      ...over,
    };
    const out: string[] = [];
    for (const [k, v] of Object.entries(values)) {
      if (v !== undefined) out.push(k, v);
    }
    return out;
  };

void test("live flag-based observation matches Python byte-for-byte (implementer ok)", () => {
  assertMatchesPython(liveArgs());
});

void test("live flag-based observation matches Python byte-for-byte (reviewer ok)", () => {
  assertMatchesPython(liveArgs({ "--role": "reviewer" }));
});

void test("flag-based observation without service-tier matches Python (unverified, no childRunId)", () => {
  assertMatchesPython(liveArgs({ "--service-tier": undefined }));
});

void test("flag-based observation without worker-run matches Python (no run_id/effective)", () => {
  assertMatchesPython(liveArgs({ "--worker-run": undefined }));
});

void test("flag-based observation with ,default expected matches Python", () => {
  assertMatchesPython(liveArgs({ "--expected": "claude:claude-opus-5-5@high,default" }));
});

void test("flag-based observation with bare local label matches Python", () => {
  assertMatchesPython(liveArgs({ "--ref": "item-42" }));
});

void test("flag-based observation with --executed-model omits executed_model from row", () => {
  assertMatchesPython(liveArgs({ "--executed-model": "claude-opus-5-5" }));
});

void test("flag-based observation with existing empty gates index matches Python", () => {
  assertMatchesPython(liveArgs(), {
    homeFiles: { "ledger.jsonl.gates.json": "{}\n" },
  });
});

void test("flag-based observation records a mismatch for the fast tier, matching Python", () => {
  assert.equal(assertMatchesPython(liveArgs({ "--service-tier": "fast" })), 3);
});

void test("flag-based observation defers safely on a malformed gate index", () => {
  assertDefers(liveArgs(), {
    homeFiles: {
      "ledger.jsonl.gates.json": JSON.stringify({
        "dispatch-check:r/github.com/o/r#42": { state: "hold" },
      }),
    },
  });
});

void test("flag-based observation keeps a malformed turn out of the row and admits an orchestrator", () => {
  assertMatchesPython(liveArgs({ "--worker-run": "bad run" }));
  assertMatchesPython(liveArgs({ "--role": "orchestrator" }));
});

const refIdentity = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "42",
  proof: { fetch: "github.com/o/r" },
};

const priorDispatchRow = (ref: string, withIdentity = true): string =>
  JSON.stringify({
    event: "dispatch-check",
    ts: "2026-03-02T11:00:00+00:00",
    repo: "r",
    ref,
    result: "ok",
    mismatches: [],
    missing: [],
    harness: "t3",
    provider: "claude",
    provider_instance: "claude",
    ...(withIdentity ? { ref_identity: refIdentity } : {}),
  }) + "\n";

function assertCliDefersWithoutHold(
  args: (work: string) => string[],
  options: SandboxOptions = {},
): void {
  const noPyBox = makeSandbox(options);
  const hybridBox = makeSandbox(options);
  const pyBox = makeSandbox(options);
  try {
    const before = tree(noPyBox.home);
    const noPy = spawnSync(process.execPath, [cli, "dispatch-check", ...args(noPyBox.work)], {
      cwd: noPyBox.work,
      encoding: "utf8",
      input: "",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: { ...noPyBox.env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
    });
    assert.equal(noPy.status, 1, `expected clean defer exit 1, got ${noPy.status}: ${noPy.stdout}`);
    assert.equal(noPy.stdout, "");
    assert.ok(noPy.stderr.includes("error: an observation records a gate\n"));
    assert.deepEqual(tree(noPyBox.home), before, "no-python defer must not write to home");

    const hybrid = spawnSync(process.execPath, [cli, "dispatch-check", ...args(hybridBox.work)], {
      cwd: hybridBox.work,
      encoding: "utf8",
      input: "",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: { ...hybridBox.env, AO_ENGINE: "hybrid" },
    });
    const py = spawnSync("python3", [orch, "dispatch-check", ...args(pyBox.work)], {
      cwd: pyBox.work,
      encoding: "utf8",
      input: "",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: { ...pyBox.env, AO_ENGINE: "python", AO_ALLOW_PYTHON: "1" },
    });
    assert.equal(hybrid.status, py.status, "hybrid exit code mismatch");
    assert.equal(
      hybrid.stdout.replaceAll(hybridBox.home, "<HOME>"),
      py.stdout.replaceAll(pyBox.home, "<HOME>"),
      "hybrid stdout mismatch",
    );
    assert.equal(hybrid.stderr, py.stderr, "hybrid stderr mismatch");
    assert.deepEqual(tree(hybridBox.home), tree(pyBox.home), "hybrid home tree mismatch");
  } finally {
    noPyBox.cleanup();
    hybridBox.cleanup();
    pyBox.cleanup();
  }
}

void test("CLI AO_ALLOW_PYTHON=0 keeps identity/transfer cases as clean defers and hybrid matches Python", () => {
  assertCliDefersWithoutHold(liveArgs({ "--ref": "https://github.com/o/r/pull/42" }), {
    homeFiles: { "ledger.jsonl": priorDispatchRow("github.com/o/r#42") },
  });
  assertCliDefersWithoutHold(liveArgs({ "--ref": "github.com/o/r#42" }), {
    homeFiles: { "ledger.jsonl": priorDispatchRow("#42") },
  });
  assertCliDefersWithoutHold(liveArgs({ "--ref": "github.com/x/y#42" }));
  assertCliDefersWithoutHold(liveArgs({ "--ref": "github.com/o/r#42" }), {
    homeFiles: { "ledger.jsonl": priorDispatchRow("github.com/o/r#42", false) },
  });
  assertCliDefersWithoutHold(liveArgs({ "--ref": "github.com/o/r#42" }), {
    homeFiles: {
      "assets.yaml": `version: 1\npreferences:\n  pay_per_use: never\n  review:\n    repo_transfers:\n      old: r\nproviders:\n  - id: claude\n    models: [claude-opus-5-5]\n`,
    },
  });
});
