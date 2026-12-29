import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  decodeUtf8Strict,
  readOrUpdateGolden,
  runPythonOracle,
  runWithPythonOracle,
} from "./python-oracle.ts";

const MISSING_PYTHON_ENV: NodeJS.ProcessEnv = { PATH: "/nonexistent" };
const HELPER_URL = new URL("./python-oracle.ts", import.meta.url).href;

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

function runIsolated(
  code: string,
  extraEnv: NodeJS.ProcessEnv,
): { status: number | null; stderr: string; stdout: string } {
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env: extraEnv,
    encoding: "utf8",
    timeout: 10_000,
  });
  return { status: res.status, stderr: res.stderr, stdout: res.stdout };
}

const PY3_OK_STUB = `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; printf 'ok\\n'`;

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

void test("runWithPythonOracle skips only when AO_ALLOW_PYTHON=0", () => {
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

void test("runWithPythonOracle supports empty PATH entry (POSIX cwd resolution)", () => {
  const stub = makeStubDir(PY3_OK_STUB);
  const prevCwd = process.cwd();
  try {
    process.chdir(stub.dir);
    const out = runPythonOracle(["-c", "pass"], { env: { PATH: ":" } });
    assert.deepStrictEqual(out, Buffer.from("ok\n"));
  } finally {
    process.chdir(prevCwd);
    stub.cleanup();
  }
});

void test("runWithPythonOracle returns async callback promise so rejections surface", async () => {
  const stub = makeStubDir(PY3_OK_STUB);
  try {
    await assert.rejects(
      async () =>
        runWithPythonOracle(
          fakeContext(),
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

void test("runPythonOracle rejects non-3.x python3 versions and non-zero exits", () => {
  const py2 = makeStubDir(`echo "Python 2.7.18"; exit 0`);
  const failStub = makeStubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; echo "boom" >&2; exit 7`,
  );
  try {
    assert.throws(() => runPythonOracle(["-c", "pass"], { env: py2.env }), /Python 3\.x/u);
    assert.throws(
      () => runPythonOracle(["-c", "pass"], { env: failStub.env }),
      /exited with status 7.*boom/u,
    );
  } finally {
    py2.cleanup();
    failStub.cleanup();
  }
});

void test("runPythonOracle kills child process group on timeout", async () => {
  const markerDir = mkdtempSync(join(tmpdir(), "ao-py-kill-"));
  const marker = join(markerDir, "survived");
  const childScript = join(markerDir, "child.cjs");
  writeFileSync(
    childScript,
    `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"), 700);\n`,
    "utf8",
  );
  const stub = makeStubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi\n` +
      `"${process.execPath}" "${childScript}" &\n` +
      `wait`,
  );
  try {
    assert.throws(
      () => runPythonOracle(["-c", "pass"], { env: stub.env, timeoutMs: 250 }),
      /timed out/u,
    );
    await delay(900);
    assert.equal(existsSync(marker), false);
  } finally {
    stub.cleanup();
    rmSync(markerDir, { recursive: true, force: true });
  }
});

void test("decodeUtf8Strict rejects invalid UTF-8 bytes", () => {
  assert.throws(() => decodeUtf8Strict(Buffer.from([0xff])), TypeError);
  assert.equal(decodeUtf8Strict(Buffer.from("ok\n")), "ok\n");
});

void test("readOrUpdateGolden rejects UPDATE_GOLDEN=1 when CI is set, empty, or ambient", () => {
  const stub = makeStubDir(PY3_OK_STUB);
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-ci-"));
  try {
    const file = join(dir, "fixture.json");
    writeFileSync(file, '["sentinel"]\n', "utf8");
    for (const ci of ["true", ""]) {
      assert.throws(
        () =>
          readOrUpdateGolden(
            file,
            { args: ["-c", "pass"], decode: (b) => [decodeUtf8Strict(b).trim()] },
            { env: { ...stub.env, CI: ci, UPDATE_GOLDEN: "1" } },
          ),
        /UPDATE_GOLDEN=1 is forbidden when CI is set/u,
      );
    }
    const child = runIsolated(
      `import { readOrUpdateGolden } from ${JSON.stringify(HELPER_URL)};\n` +
        `readOrUpdateGolden(${JSON.stringify(file)}, { args: ["-c", "pass"], decode: () => ["x"] }, { env: { PATH: ${JSON.stringify(stub.dir)}, UPDATE_GOLDEN: "1" } });`,
      { CI: "true" },
    );
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /UPDATE_GOLDEN=1 is forbidden when CI is set/u);
    assert.equal(readFileSync(file, "utf8"), '["sentinel"]\n');
  } finally {
    stub.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readOrUpdateGolden guards missing python, validation failure, and symlinks without CI", () => {
  const stub = makeStubDir(PY3_OK_STUB);
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-iso-"));
  try {
    const file = join(dir, "fixture.json");
    const target = join(dir, "target.json");
    const link = join(dir, "link.json");
    writeFileSync(file, '["sentinel"]\n', "utf8");
    writeFileSync(target, '["target"]\n', "utf8");
    symlinkSync(target, link);

    const script =
      `import assert from "node:assert/strict";\n` +
      `import { readFileSync } from "node:fs";\n` +
      `import { readOrUpdateGolden } from ${JSON.stringify(HELPER_URL)};\n` +
      `assert.throws(() => readOrUpdateGolden(${JSON.stringify(file)}, { args: ["-c", "pass"], decode: () => ["x"] }, { env: { PATH: "/nonexistent", UPDATE_GOLDEN: "1" } }), /UPDATE_GOLDEN=1 requires live python3/u);\n` +
      `assert.throws(() => readOrUpdateGolden(${JSON.stringify(file)}, { args: ["-c", "pass"], decode: () => ["garbage"] }, { env: { PATH: ${JSON.stringify(stub.dir)}, UPDATE_GOLDEN: "1" }, validate: () => { throw new Error("bad shape"); } }), /bad shape/u);\n` +
      `assert.equal(readFileSync(${JSON.stringify(file)}, "utf8"), '["sentinel"]\\n');\n` +
      `assert.throws(() => readOrUpdateGolden(${JSON.stringify(link)}, { args: ["-c", "pass"], decode: () => ["x"] }, { env: { PATH: ${JSON.stringify(stub.dir)}, UPDATE_GOLDEN: "1" } }), /symlink/u);\n` +
      `assert.throws(() => readOrUpdateGolden(${JSON.stringify(file)}, { args: ["-c", "pass"], decode: () => [new Date("2026-12-29T05:54:26Z")] }, { env: { PATH: ${JSON.stringify(stub.dir)}, UPDATE_GOLDEN: "1" } }), /host path or date/u);\n`;

    const res = runIsolated(script, {});
    assert.equal(res.status, 0, res.stderr);
  } finally {
    stub.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readOrUpdateGolden rejects host paths, dates, tainted keys, and enforces exact allow values", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-golden-hygiene-"));
  try {
    const file = join(dir, "fixture.json");
    const badValues: unknown[] = [
      ['("/home/alice/a")'],
      ["'/home/alice/a'"],
      ["url=file:///opt/a"],
      ["path=(C:\\Users\\alice)"],
      ["[/home/alice/result]"],
      ["[/tmp/result]"],
      ["started_2026-12-29T05:54:26Z"],
      [{ "/home/alice/secret": "ok" }],
      [{ "2026-12-29T05:54:26Z": "ok" }],
      ["2026-12-29 05:54:26+00:00"],
      ["date=2026-12-29"],
    ];
    for (const bad of badValues) {
      writeFileSync(file, `${JSON.stringify(bad)}\n`, "utf8");
      assert.throws(
        () =>
          readOrUpdateGolden(
            file,
            { args: ["-c", "pass"], decode: () => ["unused"] },
            { env: MISSING_PYTHON_ENV },
          ),
        /host path or date/u,
        `expected rejection for ${JSON.stringify(bad)}`,
      );
    }
    const synthetic = ["https://example.org/home/help", "route: /opt/help"];
    writeFileSync(file, `${JSON.stringify(synthetic)}\n`, "utf8");
    const loaded = readOrUpdateGolden(
      file,
      { args: ["-c", "pass"], decode: () => ["unused"] },
      {
        env: MISSING_PYTHON_ENV,
        allow: [{ value: "route: /opt/help", reason: "synthetic CLI example text" }],
      },
    );
    assert.deepStrictEqual(loaded, synthetic);
    assert.throws(
      () =>
        readOrUpdateGolden(
          file,
          { args: ["-c", "pass"], decode: () => ["unused"] },
          {
            env: MISSING_PYTHON_ENV,
            allow: [{ value: "route: /opt/help", reason: "   " }],
          },
        ),
      /reason/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
