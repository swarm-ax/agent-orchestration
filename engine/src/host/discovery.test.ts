import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  assetsProvidersHash,
  buildDiscoveryCache,
  DEFAULT_DISCOVERY_TTLS,
  detectDiscoveryHarness,
  discoveryCachePath,
  discoveryTtlSeconds,
  extractDiscoveryProviders,
  isDiscoveryCacheFresh,
  parseAvailableFileContent,
} from "./entry.ts";

const yaml = (src: string): YamlMap => parseYaml(src) as YamlMap;
const T0 = new Date("2026-12-25T10:00:00.000Z");
const plusSec = (s: number): Date => new Date(T0.getTime() + s * 1000);

void test("detectDiscoveryHarness follows explicit, env override, then extended runtime signals", () => {
  assert.equal(detectDiscoveryHarness({ T3CODE_THREAD_ID: "t-1" }, "custom"), "custom");
  assert.equal(
    detectDiscoveryHarness({ AGENT_ORCHESTRATION_HARNESS: "override-h", CODEX_THREAD_ID: "c-1" }),
    "override-h",
  );
  assert.equal(detectDiscoveryHarness({ T3CODE_THREAD_ID: "t-1" }), "t3");
  assert.equal(detectDiscoveryHarness({ CODEX_THREAD_ID: "c-1" }), "codex");
  assert.equal(detectDiscoveryHarness({ CLAUDECODE: "1" }), "claude");
  assert.equal(detectDiscoveryHarness({ ANTIGRAVITY_SESSION: "ag-1" }), "antigravity");
  assert.equal(detectDiscoveryHarness({ GEMINI_CLI_MODE: "1" }), "gemini");
  assert.equal(detectDiscoveryHarness({ T3CODE_THREAD_ID: "   ", CLAUDECODE: "" }), undefined);
});

void test("discoveryCachePath honors AO_DISCOVERY_FILE, XDG_STATE_HOME, HOME, and env suffix", () => {
  assert.equal(
    discoveryCachePath({ harness: "t3", env: { AO_DISCOVERY_FILE: "/tmp/custom.json" } }),
    "/tmp/custom.json",
  );
  assert.equal(
    discoveryCachePath({
      harness: "t3",
      env: { AO_DISCOVERY_FILE: "rel/cache.json" },
      cwd: "/tmp/work",
    }),
    "/tmp/work/rel/cache.json",
  );
  assert.equal(
    discoveryCachePath({ harness: "t3", env: { XDG_STATE_HOME: "/tmp/state" } }),
    "/tmp/state/agent-orchestration/discovery/t3.json",
  );
  assert.equal(
    discoveryCachePath({
      harness: "t3",
      environmentId: "remote-mac",
      env: { XDG_STATE_HOME: "/tmp/state" },
    }),
    "/tmp/state/agent-orchestration/discovery/t3.remote-mac.json",
  );
  assert.equal(
    discoveryCachePath({ harness: "codex", env: { HOME: "/tmp/home-a" } }),
    "/tmp/home-a/.local/state/agent-orchestration/discovery/codex.json",
  );
  assert.throws(() => discoveryCachePath({ harness: "../escape", env: { HOME: "/tmp/h" } }));
  assert.throws(() =>
    discoveryCachePath({ harness: "t3", environmentId: "a..b", env: { HOME: "/tmp/h" } }),
  );
});

void test("discoveryTtlSeconds defaults by source and honors preferences.discovery.ttl_seconds", () => {
  assert.equal(discoveryTtlSeconds("cli"), DEFAULT_DISCOVERY_TTLS.cli);
  assert.equal(discoveryTtlSeconds("hook"), 86400);
  assert.equal(discoveryTtlSeconds("file"), 86400);
  assert.equal(discoveryTtlSeconds("manual"), 1800);
  const flat = yaml("preferences:\n  discovery:\n    ttl_seconds: 900\n");
  assert.equal(discoveryTtlSeconds("cli", flat), 900);
  assert.equal(discoveryTtlSeconds("manual", flat), 900);
  const perSource = yaml(
    "preferences:\n  discovery:\n    ttl_seconds:\n      cli: 120\n      manual: 600\n",
  );
  assert.equal(discoveryTtlSeconds("cli", perSource), 120);
  assert.equal(discoveryTtlSeconds("manual", perSource), 600);
  assert.equal(discoveryTtlSeconds("hook", perSource), 86400);

  // F9: manual TTL override must never exceed verified sources' TTL.
  const excessiveManual = yaml(
    "preferences:\n  discovery:\n    ttl_seconds:\n      manual: 7200\n",
  );
  assert.equal(discoveryTtlSeconds("manual", excessiveManual), 7200);
  const tighterVerified = yaml(
    "preferences:\n  discovery:\n    ttl_seconds:\n      file: 900\n      manual: 1800\n",
  );
  assert.equal(discoveryTtlSeconds("manual", tighterVerified), 900);
});

void test("assetsProvidersHash and freshness invalidate on TTL expiry or provider add/avoid", () => {
  const base = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    used_percent: 12
  - id: pool_beta_1
    status: ok
`);
  const probeUpdated = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: low
    used_percent: 87
  - id: pool_beta_1
    status: exhausted
`);
  const avoided = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    policy: avoid
  - id: pool_beta_1
    status: ok
`);
  const added = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
  - id: pool_beta_1
    status: ok
  - id: pool_alpha_2
    status: ok
`);
  assert.equal(assetsProvidersHash(base), assetsProvidersHash(probeUpdated));
  assert.notEqual(assetsProvidersHash(base), assetsProvidersHash(avoided));
  assert.notEqual(assetsProvidersHash(base), assetsProvidersHash(added));

  const cache = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [{ id: "pool_alpha_1", can_run_child: true, models: ["m1"] }],
    assets: base,
    now: T0,
  });
  assert.equal(cache.verified, true);
  assert.equal(isDiscoveryCacheFresh(cache, { now: plusSec(60), assets: probeUpdated }), true);
  assert.equal(isDiscoveryCacheFresh(cache, { now: plusSec(86401), assets: base }), false);
  assert.equal(isDiscoveryCacheFresh(cache, { now: plusSec(60), assets: avoided }), false);
  assert.equal(isDiscoveryCacheFresh(cache, { now: plusSec(60), assets: added }), false);
});

void test("extractDiscoveryProviders strips secrets and builds normalized pairs", () => {
  const extracted = extractDiscoveryProviders({
    providers: [
      {
        providerInstanceId: "pool_alpha_1",
        canRunChildTask: true,
        apiKey: "secret-should-not-leak",
        headers: { Authorization: "Bearer secret" },
        models: [{ id: "m-1", token: "nope" }, "m-2"],
      },
      {
        providerInstanceId: "pool_alpha_2",
        canRunChildTask: false,
        models: [{ id: "m-1" }],
      },
      {
        id: "pool_beta_1",
        canRunChildTask: true,
        disabled: true,
        models: ["m-3"],
      },
    ],
  });
  assert.deepEqual(extracted.pairs, ["pool_alpha_1:m-1", "pool_alpha_1:m-2"]);
  const serialized = JSON.stringify(extracted);
  assert.ok(!serialized.includes("secret-should-not-leak"));
  assert.ok(!serialized.includes("Bearer"));
  assert.ok(!serialized.includes("nope"));
});

void test("parseAvailableFileContent handles capabilities JSON, errors, and plain pairs", () => {
  const jsonOk = parseAvailableFileContent(
    "caps.json",
    JSON.stringify({
      providers: [
        { providerInstanceId: "pool_a", canRunChildTask: true, models: [{ id: "model-1" }] },
        { providerInstanceId: "pool_b", canRunChildTask: false, models: [{ id: "model-2" }] },
      ],
    }),
  );
  assert.equal(jsonOk.ok, true);
  assert.equal(jsonOk.capabilities, true);
  assert.deepEqual(jsonOk.pairs, ["pool_a:model-1"]);

  const badJson = parseAvailableFileContent("broken.json", "{not-json");
  assert.deepEqual(badJson, { ok: false, reason: "broken.json (not valid JSON)" });

  const noChild = parseAvailableFileContent(
    "empty.json",
    JSON.stringify({ providers: [{ id: "pool_a", canRunChildTask: false, models: ["m1"] }] }),
  );
  assert.deepEqual(noChild, {
    ok: false,
    reason: "empty.json (capabilities JSON lists no provider that can run a child task)",
  });

  const emptyProviders = parseAvailableFileContent("empty.json", '{"providers":[]}');
  assert.deepEqual(emptyProviders, {
    ok: false,
    reason: "empty.json (capabilities JSON lists no provider that can run a child task)",
  });

  const t3Caps = parseAvailableFileContent(
    "caps.json",
    JSON.stringify({
      providers: [
        {
          providerInstanceId: "codex",
          canRunChildTask: true,
          models: [{ id: "gpt-6-2-sol" }, { id: "gpt-6-luna" }],
        },
        {
          providerInstanceId: "disabled-p",
          canRunChildTask: true,
          disabled: true,
          models: [{ id: "gpt-6-2-sol" }],
        },
        {
          providerInstanceId: "no-child",
          canRunChildTask: false,
          models: [{ id: "claude-opus-5-5" }],
        },
        { providerInstanceId: "empty-m", canRunChildTask: true, models: [] },
      ],
    }),
  );
  assert.equal(t3Caps.ok, true);
  assert.equal(t3Caps.capabilities, true);
  assert.deepEqual(t3Caps.pairs, ["codex:gpt-6-2-sol", "codex:gpt-6-luna"]);

  const plain = parseAvailableFileContent(
    "pairs.txt",
    "# comment\npool_a:m1, pool_b:m2 # inline\r\npool_c:m3\n",
  );
  assert.equal(plain.ok, true);
  assert.equal(plain.capabilities, false);
  assert.deepEqual(plain.pairs, ["pool_a:m1", "pool_b:m2", "pool_c:m3"]);
});
