import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { readOrUpdateGolden, runPythonOracle, runWithPythonOracle } from "./python-oracle.ts";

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

function makeStubDir(body: string): { dir: string; env: NodeJS.ProcessEnv; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "ao-py-stub-"));
  const bin = join(dir, "python3");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(bin, 0o755);
  return {
    dir,
    env: { PATH: dir },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const PY3_ECHO_STUB = `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; printf 'ok\\n'`;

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

void test("runWithPythonOracle runs callback using injected stub python3", () => {
  const stub = makeStubDir(PY3_ECHO_STUB);
  try {
    const ctx = fakeContext();
    let ran = false;
    runWithPythonOracle(
      ctx,
      () => {
        ran = true;
      },
      stub.env,
    );
    assert.equal(ran, true);
    assert.deepStrictEqual(ctx.skipped, []);
  } finally {
    stub.cleanup();
  }
});

void test("runWithPythonOracle returns async callback promise so rejections surface", async () => {
  const stub = makeStubDir(PY3_ECHO_STUB);
  try {
    const ctx = fakeContext();
    await assert.rejects(
      async () =>
        runWithPythonOracle(
          ctx,
          async () => {
            await delay(10);
            assert.fail("async oracle failure must propagate");
          },
          stub.env,
        ),
      /async oracle failure must propagate/u,
    );
  } finally {
    stub.cleanup();
  }
});

void test("runPythonOracle rejects non-3.x python3 versions", () => {
  const stub = makeStubDir(`echo "Python 2.7.18"; exit 0`);
  try {
    assert.throws(() => runPythonOracle(["-c", "print(1)"], { env: stub.env }), /Python 3\.x/u);
  } finally {
    stub.cleanup();
  }
});

void test("runPythonOracle enforces timeout on live oracle execution", () => {
  const stub = makeStubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; while :; do :; done`,
  );
  try {
    assert.throws(
      () => runPythonOracle(["-c", "pass"], { env: stub.env, timeoutMs: 250 }),
      /timed out/u,
    );
  } finally {
    stub.cleanup();
  }
});

void test("runPythonOracle distinguishes non-zero exit from missing binary", () => {
  const stub = makeStubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; echo "boom" >&2; exit 7`,
  );
  try {
    assert.throws(
      () => runPythonOracle(["-c", "pass"], { env: stub.env }),
      /exited with status 7.*boom/u,
    );
  } finally {
    stub.cleanup();
  }
});

void test("readOrUpdateGolden rejects UPDATE_GOLDEN=1 when CI is set or empty", () => {
  const stub = makeStubDir(PY3_ECHO_STUB);
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-ci-"));
  try {
    const file = join(dir, "fixture.json");
    writeFileSync(file, '["sentinel"]\n', "utf8");
    for (const ciValue of ["true", ""]) {
      assert.throws(
        () =>
          readOrUpdateGolden(file, () => ["ok"], {
            env: { ...stub.env, CI: ciValue, UPDATE_GOLDEN: "1" },
          }),
        /UPDATE_GOLDEN=1 is forbidden when CI is set/u,
      );
    }
    assert.equal(readFileSync(file, "utf8"), '["sentinel"]\n');
  } finally {
    stub.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readOrUpdateGolden rejects UPDATE_GOLDEN=1 when python3 is missing or disabled", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-missing-"));
  try {
    const file = join(dir, "fixture.json");
    assert.throws(
      () =>
        readOrUpdateGolden(file, () => ["ok"], {
          env: { ...MISSING_PYTHON_ENV, UPDATE_GOLDEN: "1" },
        }),
      /UPDATE_GOLDEN=1 requires live python3/u,
    );
    assert.throws(
      () =>
        readOrUpdateGolden(file, () => ["ok"], {
          env: { ...MISSING_PYTHON_ENV, AO_ALLOW_PYTHON: "0", UPDATE_GOLDEN: "1" },
        }),
      /UPDATE_GOLDEN=1 requires live python3/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readOrUpdateGolden does not clobber existing fixture when validation fails", () => {
  const stub = makeStubDir(PY3_ECHO_STUB);
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-clobber-"));
  try {
    const file = join(dir, "fixture.json");
    writeFileSync(file, '["sentinel"]\n', "utf8");
    assert.throws(
      () =>
        readOrUpdateGolden(file, () => ["garbage"], {
          env: { ...stub.env, UPDATE_GOLDEN: "1" },
          validate(value) {
            if (!value.every((line) => line.startsWith("note:"))) {
              throw new Error("invalid oracle output shape");
            }
          },
        }),
      /invalid oracle output shape/u,
    );
    assert.equal(readFileSync(file, "utf8"), '["sentinel"]\n');
    assert.equal(existsSync(`${file}.tmp`), false);
  } finally {
    stub.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readOrUpdateGolden rejects host paths, dates, and tainted keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-hygiene-"));
  try {
    const file = join(dir, "fixture.json");
    const badValues: unknown[] = [
      ['("/home/alice/a")'],
      ["'/home/alice/a'"],
      ["url=file:///opt/a"],
      ["path=(C:\\Users\\alice)"],
      [{ "/home/alice/secret": "ok" }],
      [{ "2026-12-29T05:54:26Z": "ok" }],
      ["2026-12-29 05:54:26+00:00"],
      ["date=2026-12-29"],
    ];
    for (const bad of badValues) {
      writeFileSync(file, `${JSON.stringify(bad)}\n`, "utf8");
      assert.throws(
        () => readOrUpdateGolden(file, () => ["unused"], { env: MISSING_PYTHON_ENV }),
        /host path or date/u,
        `expected rejection for ${JSON.stringify(bad)}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readOrUpdateGolden allows explicitly justified synthetic exceptions", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-allow-"));
  try {
    const file = join(dir, "fixture.json");
    const synthetic = ["route: /opt/help", "template=2026-12-29T05:54"];
    writeFileSync(file, `${JSON.stringify(synthetic)}\n`, "utf8");
    const loaded = readOrUpdateGolden(file, () => ["unused"], {
      env: MISSING_PYTHON_ENV,
      allow: [
        { pattern: /^route: \/opt\/help$/u, reason: "synthetic CLI example text" },
        { pattern: /^template=2026-12-29T05:54$/u, reason: "fixed synthetic timestamp example" },
      ],
    });
    assert.deepStrictEqual(loaded, synthetic);
    assert.throws(
      () =>
        readOrUpdateGolden(file, () => ["unused"], {
          env: MISSING_PYTHON_ENV,
          allow: [{ pattern: /^route:/u, reason: "   " }],
        }),
      /reason/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
