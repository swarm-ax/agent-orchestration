import assert from "node:assert/strict";
import test from "node:test";

import { inferProbe } from "../commands/assets/entry-probe-live.ts";
import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { modelPolicy } from "./policy.ts";

const pool = (text: string): YamlMap => parseYaml(text) as YamlMap;
const noAvoid = (): boolean => false;

void test("provider avoid overrides spend-first and prevents inferred or explicit probes", () => {
  const base =
    "id: codex\npolicy: avoid\ngroups:\n  - name: g\n    models: [m]\n    policy: spend-first\n";
  const inferred = pool(base);
  const explicit = pool(base + "probe: {kind: codex}\n");
  assert.equal(modelPolicy(inferred, "m", undefined, undefined, noAvoid), "avoid");
  assert.equal(inferProbe(inferred), undefined);
  assert.equal(inferProbe(explicit), undefined);
});

void test("the most restrictive policy wins across duplicate model groups", () => {
  const duplicate = pool(
    "groups:\n  - {name: one, models: [m], policy: normal}\n  - {name: two, models: [m], policy: avoid}\n",
  );
  assert.equal(modelPolicy(duplicate, "m", undefined, undefined, noAvoid), "avoid");
});
