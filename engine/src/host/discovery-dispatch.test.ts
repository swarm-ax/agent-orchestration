import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { admitDiscovery, type DiscoveryEnv } from "./discovery-guard.ts";
import {
  buildDiscoveryCache,
  detectDiscoveryHarness,
  discoveryCachePath,
  writeDiscoveryCache,
} from "./discovery.ts";

const ACP = { T3_ACP_MCP_ENDPOINT: "http://localhost", T3_ACP_MCP_NODE: "fixture" };
const NOW = new Date("2026-12-25T10:00:00Z");

function fixture(t: TestContext, signals: DiscoveryEnv) {
  const cwd = mkdtempSync(join(tmpdir(), "discovery-dispatch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { HOME: cwd, XDG_STATE_HOME: cwd, ...signals };
  const path = (harness: string) => discoveryCachePath({ harness, env, cwd });
  return {
    env,
    path,
    capture(harness: string, models: string[], expired = false) {
      const cache = buildDiscoveryCache({
        harness,
        source: "hook",
        now: expired ? new Date(NOW.getTime() - 60_000) : NOW,
        ttlSeconds: 30,
        providers: [{ id: "pool", can_run_child: true, models }],
      });
      writeDiscoveryCache(path(harness), cache);
      return cache;
    },
    select(overrides?: Partial<Parameters<typeof admitDiscovery>[0]>) {
      return admitDiscovery({ command: "select", argv: [], env, cwd, now: NOW, ...overrides });
    },
  };
}

for (const [session, env] of [
  ["antigravity", { ANTIGRAVITY_AGENT: "1" }],
  ["codex", { CODEX_THREAD_ID: "codex-thread" }],
  ["claude", { CLAUDECODE: "1" }],
] as const) {
  for (const hosted of [false, true]) {
    void test(`${session}: selects the ${hosted ? "dispatch host" : "standalone"} capture`, (t) => {
      const box = fixture(t, hosted ? { ...env, ...ACP } : env);
      const harness = hosted ? "t3" : session;
      box.capture(harness, ["model"]);
      if (!hosted) box.capture("t3", ["unrelated"]);
      assert.equal(detectDiscoveryHarness(box.env), harness);
      const selected = box.select();
      assert.equal(selected.kind, "admitted");
      assert.equal(selected.cachePath, box.path(harness));
      assert.deepEqual(selected.pairs, ["pool:model"]);
    });
  }
}

void test("ambient service metadata and an incomplete ACP connection preserve standalone discovery", () => {
  assert.equal(
    detectDiscoveryHarness({
      CLAUDECODE: "1",
      T3_BOOT_SERVICE_UNIT: "fixture",
      T3_SERVICE_LAUNCHER_CONTEXT: "fixture",
      T3_ACP_MCP_ENDPOINT: ACP.T3_ACP_MCP_ENDPOINT,
    }),
    "claude",
  );
});

void test("hosted discovery holds without a readable dispatch capture", (t) => {
  const box = fixture(t, { ...ACP, ANTIGRAVITY_AGENT: "1" });
  assert.equal(box.select().kind, "held");
  box.capture("antigravity", ["local"]);
  writeFileSync(box.path("t3"), "{}");
  assert.equal(box.select().kind, "held");
  const local = box.capture("antigravity", ["local"]);
  writeDiscoveryCache(box.path("t3"), local);
  assert.equal(box.select().kind, "held");
});

void test("a legacy thread binding preserves T3 offline capture behavior", (t) => {
  const box = fixture(t, { T3CODE_THREAD_ID: "host", CODEX_THREAD_ID: "local", AO_OFFLINE: "1" });
  box.capture("t3", ["host"], true);
  const selected = box.select();
  assert.equal(selected.kind, "admitted");
  assert.equal(selected.cachePath, box.path("t3"));
  assert.equal(selected.offlineNote, "note: using expired t3 discovery cache under AO_OFFLINE=1\n");
  box.capture("codex", ["local"]);
  assert.equal(box.select().kind, "held");
});

void test("conflicting fresh captures require a choice and explicit harnesses win", (t) => {
  const box = fixture(t, { ...ACP, CODEX_THREAD_ID: "codex-thread" });
  box.capture("t3", ["host"]);
  box.capture("codex", ["local"]);

  const result = box.select();
  assert.equal(result.kind, "held");
  assert.ok(result.stdout.includes(box.path("t3")));
  assert.ok(result.stdout.includes(box.path("codex")));
  assert.ok(result.stdout.includes("AGENT_ORCHESTRATION_HARNESS=t3 scripts/orch select"));
  assert.ok(result.stdout.includes("AGENT_ORCHESTRATION_HARNESS=codex scripts/orch select"));

  const env = { ...box.env, AGENT_ORCHESTRATION_HARNESS: "codex" };
  const explicitEnv = box.select({ env });
  assert.equal(explicitEnv.kind, "admitted");
  assert.equal(explicitEnv.cachePath, box.path("codex"));
  const explicitArg = box.select({ env, globalHarness: "t3" });
  assert.equal(explicitArg.kind, "admitted");
  assert.equal(explicitArg.cachePath, box.path("t3"));
  assert.equal(box.select({ argv: ["--available", "pool:host"] }).kind, "admitted");
});

void test("agreement and stale local captures keep the host, a stale host holds", (t) => {
  const box = fixture(t, { ...ACP, CLAUDECODE: "1", AO_OFFLINE: "1" });
  box.capture("t3", ["host", "shared"]);
  box.capture("claude", ["shared", "host"]);
  const agreed = box.select();
  assert.equal(agreed.kind, "admitted");
  assert.equal(agreed.cachePath, box.path("t3"));

  box.capture("claude", ["stale"], true);
  const fresh = box.select();
  assert.equal(fresh.kind, "admitted");
  assert.equal(fresh.cachePath, box.path("t3"));

  box.capture("t3", ["stale-host"], true);
  box.capture("claude", ["fresh-local"]);
  assert.equal(box.select().kind, "held");
});

for (const [harness, signals] of [
  ["codex", { CODEX_THREAD_ID: "local" }],
  ["claude", { CLAUDECODE: "1" }],
] as const) {
  void test(`native T3 checks the ${harness} capture before dispatch`, (t) => {
    const box = fixture(t, { T3CODE_THREAD_ID: "host", ...signals });
    box.capture("t3", ["host"]);
    box.capture(harness, ["local"]);
    const result = box.select();
    assert.equal(result.kind, "held");
    assert.ok(result.stdout.includes(box.path("t3")));
    assert.ok(result.stdout.includes(box.path(harness)));
    assert.ok(result.stdout.includes(`AGENT_ORCHESTRATION_HARNESS=${harness} scripts/orch select`));
  });
}

void test("native T3 validates cache identity even with ACP signals and offline reuse", (t) => {
  const box = fixture(t, { T3CODE_THREAD_ID: "host", ...ACP, AO_OFFLINE: "1" });
  const stale = box.capture("t3", ["host"], true);
  assert.equal(box.select().kind, "admitted");
  writeDiscoveryCache(box.path("t3"), { ...stale, harness: "codex" });
  assert.equal(box.select().kind, "held");
  writeDiscoveryCache(box.path("t3"), { ...stale, environment_id: "other" });
  assert.equal(box.select().kind, "held");
});

void test("ACP can identify the dispatch host through its call transport", () => {
  assert.equal(
    detectDiscoveryHarness({
      T3_ACP_MCP_ENDPOINT: "http://localhost",
      T3_ACP_MCP_CALL: "fixture",
      CLAUDECODE: "1",
    }),
    "t3",
  );
});
