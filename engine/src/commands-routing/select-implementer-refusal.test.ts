import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { guarded } from "./types.ts";

void test("implementer refusal surfaces without writes or locks", async () => {
  if (!process.execArgv.includes("--experimental-test-module-mocks")) {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnSync(
      process.execPath,
      ["--experimental-test-module-mocks", "--test", import.meta.filename],
      { encoding: "utf8", env },
    );
    assert.equal(child.status, 0, child.stdout + child.stderr);
    return;
  }
  const view = await import("./reviewer-view.ts");
  const { emergencyGrants } = await import("./reviewer-grants.ts");
  mock.module("./reviewer-view.ts", {
    exports: {
      ...view,
      requireDefaults: (
        _assets: unknown,
        catalog: Parameters<typeof emergencyGrants>[1],
        call: Parameters<typeof emergencyGrants>[2],
      ) =>
        emergencyGrants(
          new Map([["preferences", new Map([["approved_emergency", "invalid"]])]]),
          catalog,
          call,
        ),
    },
  });
  const { selectImplementer } = await import("./select-implementer.ts");
  const cwd = mkdtempSync(join(tmpdir(), "implementer-refusal-"));
  try {
    const path = join(cwd, "assets.yaml");
    const assets = "version: 1\nproviders:\n  - id: codex\n    status: ok\n";
    writeFileSync(path, assets);
    const flags = new Map<string, string | true>([
      ["--available", "codex:gpt-6-2-sol"],
      ["--complexity", "standard"],
      ["--risk", "low"],
      ["--surface-rule", "stacked"],
    ]);
    const result = guarded(() =>
      selectImplementer(
        flags,
        ["codex:gpt-6-2-sol"],
        { cwd, assetsPath: path, repoRoot: "", env: { HOME: cwd } },
        "",
      ),
    );
    assert.deepEqual(result, {
      kind: "handled",
      exitCode: 1,
      stdout:
        "error: invalid emergency approval\naction: fix preferences.approved_emergency in assets.yaml and rerun\n",
      stderr: "",
    });
    assert.deepEqual(readdirSync(cwd), ["assets.yaml"]);
    assert.equal(readFileSync(path, "utf8"), assets);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
