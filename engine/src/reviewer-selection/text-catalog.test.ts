import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseAssets } from "../core/assets.ts";
import { skillFile } from "../skill-dir.ts";
import { catalogModels, loadTextCatalog, requireTextAssets } from "./entry.ts";

const NOT_TEXT = (error: Error) => error.message.includes("a model ID, name or alias is not text");

void test("loadTextCatalog vets the bundled and the local file before their IDs merge", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-text-catalog-"));
  try {
    const [base, assets] = [join(dir, "catalog.yaml"), join(dir, "assets.yaml")];
    const local = join(dir, "catalog.local.yaml");
    const text = 'models:\n  - id: "1"\n    name: One\n    aliases: [uno, "1.0"]\n';
    writeFileSync(base, text);
    writeFileSync(local, "models:\n  - id: two\n");
    assert.equal(catalogModels(loadTextCatalog(base, assets)).length, 2);
    // The merge keys 1.0 as "1", so the local text ID would hide it.
    writeFileSync(base, "models:\n  - id: 1.0\n");
    writeFileSync(local, 'models:\n  - id: "1"\n');
    assert.throws(() => loadTextCatalog(base, assets), NOT_TEXT);
    writeFileSync(base, text);
    for (const bad of [
      "id: 7",
      "id: false",
      "id: two\n    aliases: [2.0]",
      "id: two\n    name: 2",
    ]) {
      writeFileSync(local, `models:\n  - ${bad}\n`);
      assert.throws(() => loadTextCatalog(base, assets), NOT_TEXT, bad);
    }
    rmSync(local);
    assert.ok(catalogModels(loadTextCatalog(skillFile("catalog.yaml"), assets)).length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("requireTextAssets refuses a pool, group or avoid model that is not text", () => {
  const vet = (text: string) => {
    const loaded = parseAssets(text, "assets.yaml", undefined, true);
    assert.ok(loaded.ok);
    requireTextAssets(loaded.assets);
  };
  const pool = "providers:\n  - id: p\n";
  vet(pool + "    models: [a]\n    groups:\n      - name: g\n        models: [a, '1.0']\n");
  vet("preferences:\n  models:\n    avoid: [a]\n");
  for (const bad of [
    pool + "    models: [1.0]\n",
    pool + "    groups:\n      - name: 7\n",
    pool + "    groups:\n      - name: g\n        models: [1.0]\n",
    "preferences:\n  models:\n    avoid: [7]\n",
  ])
    assert.throws(() => vet(bad), NOT_TEXT, bad);
});
