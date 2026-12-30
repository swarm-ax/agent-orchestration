// Autonomous unit tests for instance effort filtering on tier needs (`need-offer.ts`, `followup-quota.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";

import { scanFollowupQuota } from "../commands/landing/followup-quota.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { resolver } from "../reviewer-selection/resolve.ts";
import { usableInPool, usableThrough } from "./need-offer.ts";

const CATALOG_YAML = [
  "models:",
  "  - id: m1",
  "    family: family-a",
  "    rating: rated",
  "    cost: normal",
  "    scores:",
  "      low: 25",
  "      medium: 35",
  "      high: 45",
  "      xhigh: 80",
].join("\n");

const NOW = { ms: Date.UTC(2026, 10, 20), offsetMinutes: 0 };

void test("tier needs check instance efforts in available offers, asset pools, and reset scans", () => {
  const catalog = parseYaml(CATALOG_YAML) as YamlMap;
  const assets = parseYaml(
    "providers:\n  - id: pool-a\n    efforts: [low, medium, high]\n  - id: pool-b\n",
  ) as YamlMap;
  const resolve = resolver(catalog);
  const scan = { catalog, assets, now: NOW, resolve };

  for (const need of ["T3", "provider:pool-a/T3", "!other/T3"]) {
    assert.equal(usableThrough(scan, "pool-a:m1", need, false), undefined, need);
  }
  const found = ["pool-a:m1", "pool-b:m1"]
    .map((pair) => usableThrough(scan, pair, "T3", false))
    .filter((label): label is string => label !== undefined);
  assert.deepEqual(found, ["pool-b"]);

  const grouped = parseYaml(
    [
      "providers:",
      "  - id: pool-a",
      "    efforts: [low, medium, high]",
      "    groups:",
      "      - name: g",
      "        models: [m1]",
    ].join("\n"),
  ) as YamlMap;
  const groupedScan = { catalog, assets: grouped, now: NOW, resolve };
  const poolA = (grouped.get("providers") as YamlMap[])[0] as YamlMap;
  const groupG = (poolA.get("groups") as YamlMap[])[0] as YamlMap;
  const modelM1 = (catalog.get("models") as YamlMap[])[0] as YamlMap;
  assert.equal(
    usableInPool(groupedScan, poolA, "pool-a", modelM1, "m1", groupG, "provider:pool-a/g/T3", [
      "exhausted",
    ]),
    false,
  );

  const exhausted = parseYaml(
    [
      "providers:",
      "  - id: pool-a",
      "    status: exhausted",
      "    efforts: [low, medium, high]",
      "    groups:",
      "      - name: g",
      "        models: [m1]",
    ].join("\n"),
  ) as YamlMap;
  const quota = scanFollowupQuota(exhausted, catalog, ["pool-a:m1"], NOW).check("T3", false);
  assert.deepEqual(quota, { matched: false, usable: false, reset: undefined });
});
