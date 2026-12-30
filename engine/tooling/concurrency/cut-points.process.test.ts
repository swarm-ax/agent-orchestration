import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { test } from "node:test";

import { discoverCutPoints, makeCutPointTempDir } from "./cut-points.ts";

void test("discoverCutPoints emits pre+post cuts for sandbox child_process calls", () => {
  const result = discoverCutPoints(
    () => {
      const box = makeCutPointTempDir("ao-cut-child-");
      return { root: box.root, state: box.root, cleanup: box.cleanup };
    },
    (root) => {
      spawnSync(process.execPath, ["-e", ""], { cwd: root, encoding: "utf8" });
      execFileSync(process.execPath, ["-e", ""], { cwd: root, encoding: "utf8" });
      return "ok";
    },
  );
  assert.equal(result.outcome.ok, true);
  assert.equal(result.outcome.value, "ok");
  const ops = result.cutPoints.map((c) => c.op);
  assert.equal(ops.filter((op) => op === "spawnSync:before").length, 1);
  assert.equal(ops.filter((op) => op === "spawnSync:after").length, 1);
  assert.equal(ops.filter((op) => op === "execFileSync:before").length, 1);
  assert.equal(ops.filter((op) => op === "execFileSync:after").length, 1);
  assert.ok(ops.indexOf("spawnSync:before") < ops.indexOf("spawnSync:after"));
  assert.ok(ops.indexOf("execFileSync:before") < ops.indexOf("execFileSync:after"));
});

void test("discoverCutPoints excludes external cwd child_process calls including non-git -C sandbox args", () => {
  const outside = makeCutPointTempDir("ao-cut-outside-child-");
  try {
    const result = discoverCutPoints(
      () => {
        const box = makeCutPointTempDir("ao-cut-ext-child-");
        return { root: box.root, state: outside.root, cleanup: box.cleanup };
      },
      (outsideRoot, sandboxRoot) => {
        execFileSync(process.execPath, ["-e", ""], { cwd: outsideRoot, encoding: "utf8" });
        execFileSync(process.execPath, ["-e", "", "-C", sandboxRoot], {
          cwd: outsideRoot,
          encoding: "utf8",
        });
        return "ok";
      },
    );
    assert.equal(result.outcome.ok, true);
    assert.equal(result.outcome.value, "ok");
    assert.deepEqual(result.cutPoints, []);
  } finally {
    outside.cleanup();
  }
});
