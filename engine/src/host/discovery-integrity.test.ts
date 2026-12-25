import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { buildDiscoveryCache, checkDiscoveryIntegrity, isDiscoveryCacheFresh } from "./entry.ts";

const yaml = (src: string): YamlMap => parseYaml(src) as YamlMap;
const T0 = new Date("2026-12-25T10:00:00.000Z");
const plusSec = (s: number): Date => new Date(T0.getTime() + s * 1000);

void test("integrity checks catch subset omission, sibling accounts, and verified cache regression", () => {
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
  const fullCache = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [
      { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
      { id: "pool_alpha_2", can_run_child: true, models: ["m1"] },
      { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
    ],
    assets: twoSiblings,
    now: T0,
  });

  // Clean sandbox with no cache and no assets never complains.
  assert.deepEqual(checkDiscoveryIntegrity({ offeredPairs: ["pool_alpha_1:m1"] }), { ok: true });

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

  const disabledSibling = buildDiscoveryCache({
    harness: "t3",
    source: "file",
    providers: [
      { id: "pool_alpha_1", can_run_child: true, models: ["m1"] },
      { id: "pool_alpha_2", can_run_child: false, models: ["m1"] },
      { id: "pool_beta_1", can_run_child: true, models: ["m2"] },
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
    isDiscoveryCacheFresh(fullCache, { now: plusSec(3601), assets: twoSiblings }),
    false,
  );
  assert.deepEqual(
    checkDiscoveryIntegrity({
      assets: twoSiblings,
      existingCache: fullCache,
      now: plusSec(3601),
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
