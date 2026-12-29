// scriptc has its own implementation of child-process stdio, so a native binary runs the same cases.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { readLowering } from "../native-build-lowering.ts";
import { buildNativeProbe } from "./native-probe.ts";
import { checkStdinFlow } from "./stdin-flow-cases.ts";

const engine = fileURLToPath(new URL("../..", import.meta.url));
const probe = join(engine, "tooling", "parity", "stdin-flow-native-probe.ts");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test("a native binary gives a child all of its input, and closes standard input once", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native probe here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native probe here");
  const root = mkdtempSync(join(tmpdir(), "orch-stdin-flow-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.property(process, "env", {
    ...process.env,
    SCRIPTC_TIMING: "1",
    SCRIPTC_CACHE_DIR: "",
  });
  const binary = join(root, "stdin-flow");
  const build = buildNativeProbe(engine, root, probe, binary);
  assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
  // The engine's binary has the specialized child stdio, so the probe must have it too.
  assert.equal(readLowering(build.stderr).verdict, "once", build.stderr);
  checkStdinFlow([binary]);
});
