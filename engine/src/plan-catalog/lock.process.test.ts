import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "../parity/regex.ts";
import { readStable, replaceChecked } from "./files.ts";

function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, file: join(root, "plan.md") };
}

void test("replaceChecked releases lock on mkdtempSync failure and blocks concurrent Python writer", (t) => {
  const { root, file } = temporary(t);
  const initial = [
    "# Plan",
    "",
    "## Current state",
    "<!-- orch:items:start -->",
    "| ID | Item | State | Needs owner |",
    "| --- | --- | --- | --- |",
    "| a | First | pending | no |",
    "<!-- orch:items:end -->",
    "",
  ].join("\n");
  writeFileSync(file, initial);

  const base = readStable(file, readFileSync);
  assert.throws(
    () =>
      replaceChecked(file, base, Buffer.from(initial.replace("pending", "done")), readFileSync, {
        makeTempDir() {
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        },
      }),
    pythonRegex("ENOSPC", "i"),
  );
  assert.doesNotThrow(() =>
    replaceChecked(
      file,
      base,
      Buffer.from(initial.replace("pending", "in progress")),
      readFileSync,
    ),
  );
  assert.ok(readFileSync(file, "utf8").includes("| in progress |"));

  const orch = fileURLToPath(
    new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
  );
  const assets = join(root, "assets.yaml");
  const assetsExample = fileURLToPath(
    new URL("../../../skills/agent-orchestration/assets/assets.example.yaml", import.meta.url),
  );
  writeFileSync(assets, readFileSync(assetsExample, "utf8"));
  const freshBase = readStable(file, readFileSync);
  let pythonStatus: number | null = null;
  let pythonOutput = "";
  replaceChecked(file, freshBase, Buffer.from(initial.replace("pending", "blocked")), (path) => {
    if (pythonStatus === null) {
      const res = spawnSync(
        "python3",
        [orch, "item", file, "a", "--state", "done", "--assets", assets],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            AGENT_ORCHESTRATION_ASSETS: assets,
            AO_ENGINE: "python",
          },
        },
      );
      pythonStatus = res.status;
      pythonOutput = res.stdout + res.stderr;
    }
    return readFileSync(path);
  });
  assert.notEqual(pythonStatus, 0, pythonOutput);
  assert.match(pythonOutput, pythonRegex("locked by another writer", "i"));
  assert.ok(readFileSync(file, "utf8").includes("| blocked |"));
});
