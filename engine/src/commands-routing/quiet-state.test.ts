import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { requirePlainPath } from "./quiet-state.ts";
import { guarded, handled } from "./types.ts";

void test("unsupported assets path forms refuse without writing", () => {
  const cwd = mkdtempSync(join(tmpdir(), "quiet-path-"));
  try {
    writeFileSync(join(cwd, "assets.yaml"), "version: 1\n");
    for (const assetsPath of ["~/assets.yaml", "assets.yaml/"]) {
      const result = guarded(() => {
        requirePlainPath({ cwd, assetsPath, repoRoot: cwd, env: {} });
        return handled(0, []);
      });
      assert.deepEqual(
        result,
        handled(1, [
          "error: invalid assets path",
          "action: specify an explicit assets file path and rerun",
        ]),
      );
      assert.deepEqual(readdirSync(cwd), ["assets.yaml"]);
      assert.equal(readFileSync(join(cwd, "assets.yaml"), "utf8"), "version: 1\n");
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
