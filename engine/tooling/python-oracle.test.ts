import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readOrUpdateGolden, runWithPythonOracle } from "./python-oracle.ts";

const MISSING_PYTHON_ENV: NodeJS.ProcessEnv = { PATH: "/nonexistent" };

function fakeContext(): { skip(msg: string): void; skipped: string[] } {
  const skipped: string[] = [];
  return {
    skipped,
    skip(msg: string) {
      skipped.push(msg);
    },
  };
}

void test("runWithPythonOracle fails loudly when python3 is missing without AO_ALLOW_PYTHON=0", () => {
  const ctx = fakeContext();
  let ran = false;
  assert.throws(
    () =>
      runWithPythonOracle(
        ctx,
        () => {
          ran = true;
        },
        MISSING_PYTHON_ENV,
      ),
    /python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly/u,
  );
  assert.equal(ran, false);
  assert.deepStrictEqual(ctx.skipped, []);
});

void test("runWithPythonOracle skips with visible reason only when AO_ALLOW_PYTHON=0", () => {
  const ctx = fakeContext();
  let ran = false;
  runWithPythonOracle(
    ctx,
    () => {
      ran = true;
    },
    { ...MISSING_PYTHON_ENV, AO_ALLOW_PYTHON: "0" },
  );
  assert.equal(ran, false);
  assert.deepStrictEqual(ctx.skipped, ["python oracle skipped: AO_ALLOW_PYTHON=0"]);
});

void test("runWithPythonOracle runs callback when python3 is available", () => {
  const ctx = fakeContext();
  let ran = false;
  runWithPythonOracle(ctx, () => {
    ran = true;
  });
  assert.equal(ran, true);
  assert.deepStrictEqual(ctx.skipped, []);
});

void test("readOrUpdateGolden rejects UPDATE_GOLDEN=1 when CI is set", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-test-"));
  try {
    const file = join(dir, "fixture.json");
    assert.throws(
      () => readOrUpdateGolden(file, () => ["ok"], { CI: "true", UPDATE_GOLDEN: "1" }),
      /UPDATE_GOLDEN=1 is forbidden when CI is set/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readOrUpdateGolden rejects UPDATE_GOLDEN=1 when python3 is missing or disabled", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-test-"));
  try {
    const file = join(dir, "fixture.json");
    assert.throws(
      () =>
        readOrUpdateGolden(file, () => ["ok"], {
          ...MISSING_PYTHON_ENV,
          UPDATE_GOLDEN: "1",
        }),
      /UPDATE_GOLDEN=1 requires live python3/u,
    );
    assert.throws(
      () =>
        readOrUpdateGolden(file, () => ["ok"], {
          AO_ALLOW_PYTHON: "0",
          UPDATE_GOLDEN: "1",
        }),
      /UPDATE_GOLDEN=1 requires live python3/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readOrUpdateGolden rejects absolute host paths and ISO timestamps", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-test-"));
  try {
    const file = join(dir, "fixture.json");
    assert.throws(
      () =>
        readOrUpdateGolden(file, () => ["/home/alice/repo/file.ts"], {
          PATH: process.env["PATH"],
          UPDATE_GOLDEN: "1",
        }),
      /host path or timestamp/u,
    );
    writeFileSync(file, JSON.stringify(["2026-12-29T05:54:26Z"]) + "\n", "utf8");
    assert.throws(() => readOrUpdateGolden(file, () => ["unused"], {}), /host path or timestamp/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
