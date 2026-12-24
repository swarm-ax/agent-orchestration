// #617 twin replay T2: a side's box dies at its time. A run past `timeoutMs` is killed with its box
// and ends with exit -1, so a hung side reads as a failure, never as an answer.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { inBox } from "./box.ts";

void test("a side that runs past its time is killed and ends with exit -1", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-box-"));
  try {
    const real = { config: join(top, "real", "config"), state: join(top, "real", "state") };
    const copy = { root: join(top, "copy"), tmp: join(top, "copy.tmp") };
    for (const folder of [
      real.config,
      real.state,
      join(copy.root, "config"),
      join(copy.root, "state"),
      copy.tmp,
    ])
      mkdirSync(folder, { recursive: true });
    const call = {
      cwd: top,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      command: ["sleep", "10"],
    };
    const start = Date.now();
    assert.equal(inBox(copy, real, call, 300).exit, -1);
    assert.ok(Date.now() - start < 5000, "the box died at its time");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
