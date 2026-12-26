import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, checkDiscoveryIntegrity, isDiscoveryCacheFresh } from "./entry.ts";

const yaml = (src: string): YamlMap => parseYaml(src) as YamlMap;
const T0 = new Date("2026-12-25T10:00:00.000Z");
const plusSec = (s: number): Date => new Date(T0.getTime() + s * 1000);

const twoSiblings = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
  - id: pool_beta_1
    status: ok
    probe: { kind: beta }
  - id: pool_avoid
    status: ok
    policy: avoid
    probe: { kind: alpha }
  - id: pool_ppu
    status: ok
    pay_per_use: true
    probe: { kind: alpha }
`);

void test("integrity checks catch subset omission, sibling accounts, and verified cache regression", () => {
  const fullCache = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [
      { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
      { id: "pool_alpha_2", can_run_child: true, models: ["m1"] },
      { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
      { id: "pool_avoid", can_run_child: true, models: ["m1"] },
      { id: "pool_off", can_run_child: false, models: ["m1"] },
      { id: "pool_empty_models", can_run_child: true, models: [] },
    ],
    assets: twoSiblings,
    now: T0,
  });

  // Clean sandbox with no cache and no assets never complains.
  assert.deepEqual(checkDiscoveryIntegrity({ offeredPairs: ["pool_alpha_1:m1"] }), { ok: true });

  // Full inline offers pass: excluded (pool_avoid), disabled (pool_off), and empty-models (F7) are skipped.
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "t3",
      assets: twoSiblings,
      existingCache: fullCache,
      now: plusSec(60),
      offeredPairs: ["pool_alpha_1:m1", "pool_alpha_2:m1", "pool_beta_1:m2"],
    }),
    { ok: true },
  );

  // Subset omission against fresh cache + sibling omission in inline pairs.
  const partialInline = checkDiscoveryIntegrity({
    harness: "t3",
    assets: twoSiblings,
    existingCache: fullCache,
    now: plusSec(60),
    offeredPairs: ["pool_alpha_1:m1"],
  });
  assert.equal(partialInline.ok, false);
  assert.deepEqual(
    partialInline.issues.map((i) => i.code),
    ["subset_omission", "sibling_omission"],
  );
  assert.deepEqual(partialInline.issues[0]?.omitted, ["pool_alpha_2", "pool_beta_1"]);
  assert.deepEqual(partialInline.issues[1]?.omitted, ["pool_alpha_2"]);

  // Different probe.kind does NOT trigger sibling_omission on a cold host.
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "codex",
      assets: twoSiblings,
      offeredPairs: ["pool_beta_1:m2"],
    }),
    { ok: true },
  );

  // Structured candidate omitting active sibling is rejected; marking can_run_child: false is accepted.
  const missingSibling = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [
      { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
      { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
    ],
    assets: twoSiblings,
    now: plusSec(120),
  });
  const missingRes = checkDiscoveryIntegrity({
    assets: twoSiblings,
    existingCache: fullCache,
    now: plusSec(120),
    candidate: missingSibling,
  });
  assert.equal(missingRes.ok, false);
  assert.deepEqual(
    missingRes.issues.map((i) => i.code),
    ["sibling_omission", "pool_regression"],
  );
  // F3 & F6: pool_avoid (excluded) and pool_off (can_run_child: false) are NOT in pool_regression.
  assert.deepEqual(missingRes.issues[1]?.omitted, ["pool_alpha_2"]);

  // Disabled sibling in candidate passes; F3: dropping excluded pool_avoid & disabled pool_off passes.
  const disabledSibling = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [
      { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
      { id: "pool_alpha_2", can_run_child: false, models: ["m1"] },
      { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
      { id: "pool_empty_models", can_run_child: true, models: [] },
    ],
    assets: twoSiblings,
    now: plusSec(120),
  });
  assert.deepEqual(
    checkDiscoveryIntegrity({
      assets: twoSiblings,
      existingCache: fullCache,
      now: plusSec(120),
      candidate: disabledSibling,
    }),
    { ok: true },
  );

  // Unverified manual cannot overwrite fresh verified cache; stale cache allows update.
  const manualCand = buildDiscoveryCache({
    harness: "t3",
    source: "manual",
    providers: fullCache.providers,
    assets: twoSiblings,
    now: plusSec(120),
  });
  assert.equal(manualCand.verified, false);
  const manualRes = checkDiscoveryIntegrity({
    assets: twoSiblings,
    existingCache: fullCache,
    now: plusSec(120),
    candidate: manualCand,
  });
  assert.equal(manualRes.ok, false);
  assert.equal(manualRes.issues[0]?.code, "verified_regression");

  // Expired cache allows update; older verified candidate is rejected without --replace.
  assert.equal(
    isDiscoveryCacheFresh(fullCache, { now: plusSec(604801), assets: twoSiblings }),
    false,
  );
  assert.deepEqual(
    checkDiscoveryIntegrity({
      assets: twoSiblings,
      existingCache: fullCache,
      now: plusSec(604801),
      candidate: manualCand,
    }),
    { ok: true },
  );
  const olderFile = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: fullCache.providers,
    assets: twoSiblings,
    now: plusSec(-60),
  });
  const olderRes = checkDiscoveryIntegrity({
    assets: twoSiblings,
    existingCache: fullCache,
    now: plusSec(60),
    candidate: olderFile,
  });
  assert.equal(olderRes.ok, false);
  assert.equal(olderRes.issues[0]?.code, "verified_regression");

  // Plain pair list cannot update the shared cache.
  const plainWrite = checkDiscoveryIntegrity({
    offeredPairs: ["pool_alpha_1:m1", "pool_alpha_2:m1"],
    forCacheWrite: true,
  });
  assert.equal(plainWrite.ok, false);
  assert.equal(plainWrite.issues[0]?.code, "unstructured_cache_write");

  // Explicit replace bypasses pool_regression for verified candidates.
  assert.deepEqual(
    checkDiscoveryIntegrity({
      existingCache: fullCache,
      now: plusSec(120),
      candidate: missingSibling,
      replace: true,
    }),
    { ok: true },
  );
});

void test("F1 & F7: inline pairs never demand a sibling disabled or with no models in fresh cache", () => {
  for (const sibling of [
    { id: "pool_alpha_2", can_run_child: false, models: ["m1"] },
    { id: "pool_alpha_2", can_run_child: true, models: [] },
  ]) {
    const cache = buildDiscoveryCache({
      harness: "t3",
      source: "file",
      providers: [{ id: "pool_alpha_1", can_run_child: true, models: ["m1"] }, sibling],
      assets: twoSiblings,
      now: T0,
    });
    assert.deepEqual(
      checkDiscoveryIntegrity({
        harness: "t3",
        assets: twoSiblings,
        existingCache: cache,
        now: plusSec(60),
        offeredPairs: ["pool_alpha_1:m1"],
      }),
      { ok: true },
    );
  }
});

void test("F2 & F6: harnesses.<h>.providers allowlist scopes siblings and cache omissions", () => {
  const scopedAssets = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
  - id: pool_beta_1
    status: ok
    probe: { kind: beta }
harnesses:
  solo:
    providers:
      pool_alpha_1: {}
  multi:
    providers:
      pool_alpha_1: {}
      pool_beta_1: {}
`);
  const wideCache = buildDiscoveryCache({
    harness: "solo",
    source: "file",
    providers: [
      { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
      { id: "pool_alpha_2", can_run_child: true, models: ["m1"] },
      { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
    ],
    assets: scopedAssets,
    now: T0,
  });

  // Single-provider harness allowlist: neither pool_alpha_2 nor pool_beta_1 is demanded (inline or candidate).
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "solo",
      assets: scopedAssets,
      existingCache: wideCache,
      now: plusSec(60),
      offeredPairs: ["pool_alpha_1:m1"],
    }),
    { ok: true },
  );
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "solo",
      assets: scopedAssets,
      existingCache: wideCache,
      now: plusSec(120),
      candidate: buildDiscoveryCache({
        harness: "solo",
        source: "file",
        providers: [{ id: "pool_alpha_1", can_run_child: true, models: ["m1"] }],
        assets: scopedAssets,
        now: plusSec(120),
      }),
    }),
    { ok: true },
  );

  // Multi-provider harness allowlist (§5.6): different probe.kind (pool_beta_1) is NOT a sibling.
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "multi",
      assets: scopedAssets,
      offeredPairs: ["pool_alpha_1:m1"],
    }),
    { ok: true },
  );

  // Same probe.kind sibling within harnesses.<h>.providers IS demanded.
  const multiSibAssets = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_alpha_2
    status: ok
    probe: { kind: alpha }
  - id: pool_beta_1
    status: ok
    probe: { kind: beta }
harnesses:
  multi:
    providers:
      pool_alpha_1: {}
      pool_alpha_2: {}
      pool_beta_1: {}
`);
  const multiSib = checkDiscoveryIntegrity({
    harness: "multi",
    assets: multiSibAssets,
    offeredPairs: ["pool_alpha_1:m1"],
  });
  assert.equal(multiSib.ok, false);
  assert.equal(multiSib.issues[0]?.code, "sibling_omission");
  assert.deepEqual(multiSib.issues[0].omitted, ["pool_alpha_2"]);
});

void test("F4: inferred probe.kind matches siblings without explicit probe blocks", () => {
  const inferredAssets = yaml(`version: 1
providers:
  - id: antigravity
    status: ok
  - id: pool_ag_second
    status: ok
    probe: { kind: antigravity }
`);
  const partial = checkDiscoveryIntegrity({
    harness: "t3",
    assets: inferredAssets,
    offeredPairs: ["antigravity:m1"],
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.issues[0]?.code, "sibling_omission");
  assert.deepEqual(partial.issues[0].omitted, ["pool_ag_second"]);
});

void test("F5: excludeProviders suppresses subset, sibling, and regression omissions", () => {
  const fullCache = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [
      { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
      { id: "pool_alpha_2", can_run_child: true, models: ["m1"] },
    ],
    assets: twoSiblings,
    now: T0,
  });
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "t3",
      assets: twoSiblings,
      existingCache: fullCache,
      now: plusSec(60),
      offeredPairs: ["pool_alpha_1:m1"],
      excludeProviders: ["pool_alpha_2"],
    }),
    { ok: true },
  );
  const droppedCand = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [{ id: "pool_alpha_1", can_run_child: true, models: ["m1"] }],
    assets: twoSiblings,
    now: plusSec(120),
  });
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "t3",
      assets: twoSiblings,
      existingCache: fullCache,
      now: plusSec(120),
      candidate: droppedCand,
      excludeProviders: ["pool_alpha_2"],
    }),
    { ok: true },
  );
});

void test("F6: cli/hook exemption, canonicalProvider, pay_per_use ask, and hash freshness", () => {
  const fullCache = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [
      { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
      { id: "pool_alpha_2", can_run_child: true, models: ["m1"] },
    ],
    assets: twoSiblings,
    now: T0,
  });

  // cli and hook sources bypass pool_regression and older-timestamp regression.
  for (const source of ["cli", "hook"] as const) {
    const authoritative = buildDiscoveryCache({
      harness: "t3",
      source,
      providers: [{ id: "pool_alpha_1", can_run_child: true, models: ["m1"] }],
      assets: twoSiblings,
      now: plusSec(-30),
    });
    assert.deepEqual(
      checkDiscoveryIntegrity({
        existingCache: fullCache,
        now: plusSec(60),
        candidate: authoritative,
      }),
      { ok: true },
    );
  }

  // canonicalProvider resolves aliases before subset and sibling checks.
  const aliasMap: Record<string, string> = { alias_a1: "pool_alpha_1", alias_a2: "pool_alpha_2" };
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "t3",
      assets: twoSiblings,
      existingCache: fullCache,
      now: plusSec(60),
      offeredPairs: ["alias_a1:m1", "alias_a2:m1"],
      canonicalProvider: (id) => aliasMap[id] ?? id,
    }),
    { ok: true },
  );

  // preferences.pay_per_use: ask makes pay_per_use: true pools active siblings.
  const askAssets = yaml(`version: 1
preferences:
  pay_per_use: ask
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_ppu
    status: ok
    pay_per_use: true
    probe: { kind: alpha }
`);
  const ppuRes = checkDiscoveryIntegrity({
    harness: "t3",
    assets: askAssets,
    offeredPairs: ["pool_alpha_1:m1"],
  });
  assert.equal(ppuRes.ok, false);
  assert.equal(ppuRes.issues[0]?.code, "sibling_omission");
  assert.deepEqual(ppuRes.issues[0].omitted, ["pool_ppu"]);

  // Hash-based freshness invalidation: cache built for different assets is ignored.
  const modifiedAssets = yaml(`version: 1
providers:
  - id: pool_alpha_1
    status: ok
    probe: { kind: alpha }
  - id: pool_gamma_1
    status: ok
    probe: { kind: gamma }
`);
  assert.deepEqual(
    checkDiscoveryIntegrity({
      harness: "t3",
      assets: modifiedAssets,
      existingCache: fullCache,
      now: plusSec(60),
      offeredPairs: ["pool_alpha_1:m1"],
    }),
    { ok: true },
  );

  // Older verified file candidate may overwrite a fresher unverified manual cache.
  const freshManual = buildDiscoveryCache({
    harness: "t3",
    source: "manual",
    providers: fullCache.providers,
    assets: twoSiblings,
    now: T0,
  });
  const olderVerified = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: fullCache.providers,
    assets: twoSiblings,
    now: plusSec(-60),
  });
  assert.deepEqual(
    checkDiscoveryIntegrity({
      assets: twoSiblings,
      existingCache: freshManual,
      now: plusSec(60),
      candidate: olderVerified,
    }),
    { ok: true },
  );
});
