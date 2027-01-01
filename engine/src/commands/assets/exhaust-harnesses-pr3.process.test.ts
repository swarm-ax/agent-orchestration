// Differential and under-lock parity tests for PR 3/3 of #3235:
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// `admit.ts` `allowHarnesses` + type-tagged `preferences.ledger` guard key (`absent == {}`).
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { admitAssetsMapping } from "./admit.ts";
import { runExhaust, type ExhaustEnv } from "./entry-k5.ts";
import { ledgerGuardKey } from "./exhaust-ledger-key.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

const ORCH_PY = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const SKILL_MD = new URL("../../../../skills/agent-orchestration/SKILL.md", import.meta.url)
  .pathname;
const NOW = "2026-12-25T10:00:00+00:00";
const HOST_ID = "0123456789abcdef0123456789abcdef";
const SKILL_VERSION =
  readFileSync(SKILL_MD, "utf8")
    .split("\n")
    .find((line) => line.startsWith('  version: "'))
    ?.slice('  version: "'.length)
    .replace('"', "") ?? "";
if (SKILL_VERSION === "") throw new Error("metadata.version not found in SKILL.md");

type Sandbox = { root: string; home: string; assets: string; ledger: string; cleanup: () => void };

function makeSandbox(assetsText?: string): Sandbox {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-exhaust-pr3-"));
  const home = join(root, "home");
  const cfg = join(home, ".config", "agent-orchestration");
  const st = join(home, ".local", "state", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  mkdirSync(st, { recursive: true });
  const [assets, ledger] = [join(cfg, "assets.yaml"), join(cfg, "ledger.jsonl")];
  if (assetsText !== undefined) writeFileSync(assets, assetsText, "utf8");
  writeFileSync(join(st, "host-id"), `${HOST_ID}\n`, "utf8");
  return {
    root,
    home,
    assets,
    ledger,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeEnv(sb: Sandbox, extra: Record<string, string | undefined> = {}): ExhaustEnv {
  return {
    cwd: sb.root,
    assetsPath: sb.assets,
    skillVersion: SKILL_VERSION,
    durable: false,
    env: {
      HOME: sb.home,
      XDG_STATE_HOME: join(sb.home, ".local", "state"),
      AGENT_ORCHESTRATION_ASSETS: sb.assets,
      AO_HOST_ID: HOST_ID,
      AO_ENGINE: "ts",
      AO_ALLOW_PYTHON: "0",
      T3CODE_THREAD_ID: "thread-pr3",
      TZ: "UTC",
      PATH: process.env.PATH,
      ...extra,
    },
  };
}

function runPython(sb: Sandbox, argv: readonly string[]) {
  const res = spawnSync(
    "python3",
    [ORCH_PY, "exhaust", ...argv, "--assets", sb.assets, "--now", NOW],
    {
      cwd: sb.root,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env: {
        HOME: sb.home,
        AO_ENGINE: "python",
        AO_NATIVE: "0",
        AO_OFFLINE: "1",
        AO_LEDGER_CACHE: "0",
        XDG_STATE_HOME: join(sb.home, ".local", "state"),
        AGENT_ORCHESTRATION_ASSETS: sb.assets,
        AO_HOST_ID: HOST_ID,
        T3CODE_THREAD_ID: "thread-pr3",
        TZ: "UTC",
        PATH: process.env.PATH ?? "",
      },
    },
  );
  return {
    rc: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    assets: readFileSync(sb.assets, "utf8"),
  };
}

function runInjected(initial: string | undefined, mutated: string, argv: readonly string[]) {
  const sb = makeSandbox(initial);
  const baseOps = nodeAssetsFileOps();
  let injected = false;
  const inject = (path: string) => {
    if (!injected && path === sb.assets) {
      injected = true;
      writeFileSync(sb.assets, mutated, "utf8");
    }
  };
  const ops = {
    ...baseOps,
    lstat: (path: string) => {
      if (initial === undefined) inject(path);
      return baseOps.lstat(path);
    },
    readFile: (path: string) => {
      if (initial !== undefined) inject(path);
      return baseOps.readFile(path);
    },
  };
  resetWrite();
  const result = runExhaust([...argv, "--assets", sb.assets, "--now", NOW], makeEnv(sb), { ops });
  const guard = writeGuard(["exhaust"]);
  const afterAssets = existsSync(sb.assets) ? readFileSync(sb.assets, "utf8") : undefined;
  const ledgerExists = existsSync(sb.ledger);
  sb.cleanup();
  return { result, guard, afterAssets, ledgerExists, injected };
}

const BASIC = `version: 1
updated: 2026-12-01T00:00:00+00:00
providers:
  - id: pool-a
    status: ok
`;

await test("stable harnesses.t3.preferences.relative_reset_lag_minutes: 1 matches Python", () => {
  const yaml = `${BASIC}harnesses:\n  t3:\n    preferences:\n      relative_reset_lag_minutes: 1\n`;
  const argv = ["pool-a", "resets in 2h", "--run-id", "r-lag", "--repo", "demo"];
  const pySb = makeSandbox(yaml);
  const tsSb = makeSandbox(yaml);
  try {
    const py = runPython(pySb, argv);
    resetWrite();
    const ts = runExhaust([...argv, "--assets", tsSb.assets, "--now", NOW], makeEnv(tsSb));
    const guard = writeGuard(["exhaust"]);
    assert.equal(py.rc, 0, py.stderr);
    assert.equal(ts.status, "handled", JSON.stringify(ts));
    assert.equal(ts.exitCode, py.rc);
    assert.equal(ts.stdout, py.stdout);
    assert.equal(readFileSync(tsSb.assets, "utf8"), py.assets);
    assert.notEqual(guard, undefined);
  } finally {
    pySb.cleanup();
    tsSb.cleanup();
  }
});

await test("under-lock injection of harnesses.t3.preferences.ledger.repo_aliases retries with zero writes", () => {
  const argv = ["pool-a", "resets in 2h", "--run-id", "r-h-ledger", "--repo", "demo"];
  const mutated = `${BASIC}harnesses:\n  t3:\n    preferences:\n      ledger:\n        repo_aliases:\n          demo: canonical-demo\n`;
  const { result, guard, afterAssets, ledgerExists } = runInjected(BASIC, mutated, argv);
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout.startsWith("action: assets changed during write; rerun "), true);
  assert.equal(guard, undefined);
  assert.equal(afterAssets, mutated);
  assert.equal(ledgerExists, false);
});

await test("under-lock injection of root preferences.ledger.repo_aliases retries with zero writes", () => {
  const argv = ["pool-a", "resets in 2h", "--run-id", "r-r-ledger", "--repo", "demo"];
  const mutated = `${BASIC}preferences:\n  ledger:\n    repo_aliases:\n      demo: canonical-demo\n`;
  const { result, guard, afterAssets, ledgerExists } = runInjected(BASIC, mutated, argv);
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout.startsWith("action: assets changed during write; rerun "), true);
  assert.equal(guard, undefined);
  assert.equal(afterAssets, mutated);
  assert.equal(ledgerExists, false);
});

await test("R2b: map ledger replaced by equivalent nested list under lock retries with zero writes", () => {
  const argv = ["pool-a", "resets in 2h", "--run-id", "r-r2b-alias", "--repo", "demo"];
  const initial = `${BASIC}preferences:\n  ledger:\n    repo_aliases:\n      demo: canonical-demo\n`;
  const mutated = `${BASIC}preferences:\n  ledger:\n    - [repo_aliases, [[demo, canonical-demo]]]\n`;
  const { result, guard, afterAssets, ledgerExists } = runInjected(initial, mutated, argv);
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout.startsWith("action: assets changed during write; rerun "), true);
  assert.equal(guard, undefined);
  assert.equal(afterAssets, mutated);
  assert.equal(ledgerExists, false);
});

await test("R2b: rotate_bytes type change under lock retries with zero writes", () => {
  const argv = ["pool-a", "resets in 2h", "--run-id", "r-r2b-rot", "--repo", "demo"];
  const initial = `${BASIC}preferences:\n  ledger:\n    rotate_bytes: 100\n`;
  const asString = `${BASIC}preferences:\n  ledger:\n    rotate_bytes: "100"\n`;
  const asList = `${BASIC}preferences:\n  ledger:\n    - [rotate_bytes, 100]\n`;
  for (const mutated of [asString, asList]) {
    const { result, guard, afterAssets, ledgerExists } = runInjected(initial, mutated, argv);
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout.startsWith("action: assets changed during write; rerun "), true);
    assert.equal(guard, undefined);
    assert.equal(afterAssets, mutated);
    assert.equal(ledgerExists, false);
  }
});

await test("R5: absent assets.yaml concurrently created with pool-b preserves both pools", () => {
  const argv = ["pool-a", "resets in 2h", "--run-id", "r-r5", "--repo", "demo"];
  const created = `version: 1\nupdated: 2026-12-01T00:00:00+00:00\nproviders:\n  - id: pool-b\n    status: ok\n`;
  const { result, guard, afterAssets, ledgerExists } = runInjected(undefined, created, argv);
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, 0, result.stdout);
  assert.notEqual(guard, undefined);
  assert.equal(ledgerExists, true);
  assert.equal(afterAssets !== undefined && afterAssets.includes("id: pool-b"), true, afterAssets);
  assert.equal(afterAssets !== undefined && afterAssets.includes("id: pool-a"), true, afterAssets);
  assert.equal(
    afterAssets !== undefined && afterAssets.includes("status: exhausted"),
    true,
    afterAssets,
  );
});

await test("ledgerGuardKey sorts map keys deterministically without mutating Map order", () => {
  type Assets = Parameters<typeof ledgerGuardKey>[0];
  const aliases1 = new Map<string, unknown>([
    ["z", "Z"],
    ["a", "A"],
  ]);
  const ledger1 = new Map<string, unknown>([
    ["rotate_bytes", 100],
    ["repo_aliases", aliases1],
  ]);
  const first = new Map([["preferences", new Map([["ledger", ledger1]])]]) as Assets;
  const aliases2 = new Map<string, unknown>([
    ["a", "A"],
    ["z", "Z"],
  ]);
  const ledger2 = new Map<string, unknown>([
    ["repo_aliases", aliases2],
    ["rotate_bytes", 100],
  ]);
  const second = new Map([["preferences", new Map([["ledger", ledger2]])]]) as Assets;
  const beforeOrder = [...ledger1.keys()];
  assert.equal(ledgerGuardKey(first), ledgerGuardKey(second));
  assert.deepEqual([...ledger1.keys()], beforeOrder);
});

await test("admitAssetsMapping default still defers harnesses overlay and duplicate provider id", () => {
  const withHarness = `${BASIC}harnesses:\n  t3:\n    preferences:\n      max_concurrent: 1\n`;
  assert.throws(
    () => admitAssetsMapping(withHarness),
    (err: unknown) => String(err).includes("harnesses overlay"),
  );
  const withDup = "version: 1\nproviders:\n  - id: pool-a\n  - id: POOL-A\n";
  assert.throws(
    () => admitAssetsMapping(withDup),
    (err: unknown) => String(err).includes("duplicate provider id"),
  );
});
