import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { cases as approvalTwinCases } from "../../tooling/parity/twin/rows/closed-assets-approvals.ts";
import { checkedAssets } from "../commands/ops/check.ts";
import type { YamlMap } from "../core/yaml.ts";
import { requireRankScalars } from "./assets-shape.ts";
import { projectFollowups, projectSelectQuotaMetadata } from "./select-asset-validation.ts";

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
      projectSelectQuotaMetadata(projectFollowups(requireRankScalars(assets, "", {}, true)));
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

void test("twin rows labelled full truly hit checkedAssets and fallback rows are labelled", () => {
  const fullRows = approvalTwinCases.filter((row) => row.name.includes("(full,"));
  const fallbackRows = approvalTwinCases.filter((row) =>
    row.name.includes("(restricted-fallback,"),
  );
  assert.equal(fullRows.length, 8);
  assert.equal(fallbackRows.length, 4);

  for (const row of fullRows)
    assert.equal(probeReader(row.files ?? {}), "full", `${row.name} fell back unexpectedly`);

  for (const row of fallbackRows)
    assert.equal(
      probeReader(row.files ?? {}),
      "the merged catalog needs Python's report",
      `${row.name} should hit the restricted fallback`,
    );

  // Representative non-default service_tier and non-list approved_fast also stay on the full path.
  const assetsFile = "home/.config/agent-orchestration/assets.yaml";
  for (const doc of [
    "version: 1\nproviders:\n  - {id: codex, status: ok, service_tier: fast}\n",
    "version: 1\nproviders:\n  - {id: codex, status: ok, service_tier: fast-when-approved}\n",
    "version: 1\nproviders:\n  - {id: codex, status: ok}\npreferences:\n  approved_fast: {target: codex}\n",
  ])
    assert.equal(probeReader({ [assetsFile]: doc }), "full");

  assert.equal(
    probeReader({
      [assetsFile]: "version: 1\nproviders:\n  - {id: codex, status: ok, service_tier: fixture}\n",
    }),
    "the assets file needs the full check",
  );
  assert.equal(
    probeReader({
      [assetsFile]:
        "version: 1\nproviders:\n  - {id: codex, status: ok}\npreferences:\n  approved_emergency: {target: codex}\n",
    }),
    "the assets file needs the full check",
  );
});
