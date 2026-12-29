import assert from "node:assert/strict";
import test from "node:test";

import {
  plainPool,
  selectApprovalPreferenceRules,
  selectApprovalProviderRules,
} from "../commands/ops/check-data.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { requireClosedAssets } from "./assets-shape.ts";
import { requireQuietAssets } from "./quiet-assets.ts";
import { guarded, handled } from "./types.ts";

function parse(source: string): YamlMap {
  const doc = parseYaml(source);
  assert.ok(doc instanceof Map);
  return doc;
}

function deferReason(run: () => void): string | undefined {
  const result = guarded(() => {
    run();
    return handled(0, []);
  });
  return result.kind === "defer" ? result.reason : undefined;
}

const dummyPath = "/nonexistent/assets.yaml";

void test("closed reader and select refusals share the approval and service_tier rules", () => {
  const providerRules = new Map(selectApprovalProviderRules());
  const preferenceRules = new Map(selectApprovalPreferenceRules());
  assert.deepEqual([...providerRules.keys()], ["service_tier"]);
  assert.deepEqual([...preferenceRules.keys()], ["approved_emergency", "approved_fast"]);

  for (const tier of ["default", "fast", "fast-when-approved"]) {
    const doc = parse(`version: 1\nproviders:\n  - {id: codex, status: ok, service_tier: ${tier}}`);
    assert.equal(
      deferReason(() => requireClosedAssets(doc)),
      undefined,
    );
    assert.equal(
      deferReason(() => requireQuietAssets(doc, dummyPath, true)),
      undefined,
    );
  }
  for (const tier of ["fixture", "[fast]", "null"]) {
    const doc = parse(`version: 1\nproviders:\n  - {id: codex, status: ok, service_tier: ${tier}}`);
    assert.equal(
      deferReason(() => requireClosedAssets(doc)),
      "assets shape",
    );
    assert.equal(
      deferReason(() => requireQuietAssets(doc, dummyPath, true)),
      "a provider needs the full check",
    );
  }
});

void test("approval list fields accept lists in select readers and stay strict elsewhere", () => {
  for (const [key, entry] of [
    ["approved_emergency", "[gpt-6-2-sol@max]"],
    ["approved_fast", "[codex]"],
  ] as const) {
    const valid = parse(
      `version: 1\nproviders:\n  - {id: codex, status: ok}\npreferences:\n  ${key}: ${entry}`,
    );
    assert.equal(
      deferReason(() => requireClosedAssets(valid)),
      undefined,
    );
    assert.equal(
      deferReason(() => requireQuietAssets(valid, dummyPath, true)),
      undefined,
    );
    assert.equal(
      deferReason(() => requireQuietAssets(valid, dummyPath)),
      "preferences need Python",
    );

    const nonList = parse(
      `version: 1\nproviders:\n  - {id: codex, status: ok}\npreferences:\n  ${key}: nope`,
    );
    assert.equal(
      deferReason(() => requireClosedAssets(nonList)),
      "assets shape",
    );
    assert.equal(
      deferReason(() => requireQuietAssets(nonList, dummyPath, true)),
      "preferences need Python",
    );
  }
});

void test("plainPool and default requireQuietAssets keep service_tier restricted to default", () => {
  const fast = parse(`version: 1\nproviders:\n  - {id: codex, status: ok, service_tier: fast}`);
  const providers = fast.get("providers");
  assert.ok(Array.isArray(providers) && providers[0] !== undefined);
  assert.equal(plainPool(providers[0]), false);
  assert.equal(
    deferReason(() => requireQuietAssets(fast, dummyPath)),
    "a provider needs the full check",
  );
});

void test("negative control: unknown root key is still rejected", () => {
  const doc = parse("version: 1\nproviders:\n  - {id: codex, status: ok}\nunmodelled: true");
  assert.equal(
    deferReason(() => requireClosedAssets(doc)),
    "assets shape",
  );
});
