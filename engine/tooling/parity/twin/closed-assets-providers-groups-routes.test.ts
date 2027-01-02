import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { requireRankScalars } from "../../../src/commands-routing/assets-shape.ts";
import {
  projectFollowups,
  projectSelectPreferences,
  projectSelectQuotaMetadata,
} from "../../../src/commands-routing/select-asset-validation.ts";
import { checkedAssets } from "../../../src/commands/ops/check.ts";
import type { YamlMap } from "../../../src/core/yaml.ts";
import { cases as providerGroupCases } from "./rows/closed-assets-providers-groups.ts";

function probeReader(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-reader-probe-"));
  try {
    for (const [rel, contents] of Object.entries(files)) {
      const target = join(dir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    }
    const assetsPath = join(dir, "home/.config/agent-orchestration/assets.yaml");
    const view = (assets: YamlMap) =>
      projectSelectPreferences(
        projectSelectQuotaMetadata(projectFollowups(requireRankScalars(assets, "", {}, true))),
      );
    try {
      checkedAssets(assetsPath, 0, false, view);
      return "full";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("twin rows labelled full truly hit checkedAssets and fallback rows fall back", () => {
  const fullRows = providerGroupCases.filter((row) => row.name.includes("(full,"));
  const fallbackRows = providerGroupCases.filter((row) =>
    row.name.includes("(restricted-fallback,"),
  );
  assert.equal(fullRows.length, 21);
  assert.equal(fallbackRows.length, 2);

  for (const row of fullRows)
    assert.equal(probeReader(row.files ?? {}), "full", `${row.name} fell back unexpectedly`);

  for (const row of fallbackRows) {
    const result = probeReader(row.files ?? {});
    assert.equal(
      result,
      "the assets file needs the full check",
      `${row.name} should hit the restricted fallback`,
    );
  }
});
