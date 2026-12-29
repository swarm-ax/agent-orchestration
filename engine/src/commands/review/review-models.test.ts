import assert from "node:assert/strict";
import { test } from "node:test";

import type { YamlMap } from "../../core/yaml.ts";
import {
  configuredPools,
  freshContextEligible,
  modelId,
  resolveReviewModel,
  sameSpelling,
} from "./review-models.ts";
import { PythonRaises } from "./values.ts";

void test("lowercase model and pool names retain accents and strip Unicode spaces", () => {
  const model: YamlMap = new Map(
    Object.entries({ id: "Élan", aliases: ["Niño"], provider: "HÔTE" }),
  );
  const catalog: YamlMap = new Map([["models", [model]]]);
  for (const name of [" éLAN ", "\u3000NIÑO", "hôte:élan"]) {
    assert.equal(resolveReviewModel(catalog, name), model);
  }
  assert.equal(sameSpelling(model, new Map([["id", "niño"]])), true);
  const providers = [new Map([["id", "\u3000HÔTE\u00a0"]])];
  assert.deepEqual(
    configuredPools(() => new Map([["providers", providers]])),
    new Set(["hôte"]),
  );
});

void test("identity comparison folds sharp s while the resolver uses lower", () => {
  const author = new Map([
    ["id", "Straße"],
    ["family", "a"],
  ]);
  const reviewer = new Map([
    ["id", "strasse"],
    ["family", "b"],
  ]);
  assert.equal(resolveReviewModel(new Map([["models", [author]]]), "strasse"), undefined);
  assert.equal(freshContextEligible(author, reviewer), false);
});

void test("catalog iteration skips non-models and refuses malformed resolved identities", () => {
  for (const models of ["abc", new Map([["name", "abc"]])]) {
    const catalog: YamlMap = new Map([["models", models]]);
    assert.equal(resolveReviewModel(catalog, "abc"), undefined);
  }
  assert.throws(() => resolveReviewModel(new Map([["models", 5]]), "abc"), PythonRaises);
  assert.throws(() => modelId(new Map()), PythonRaises);
});
