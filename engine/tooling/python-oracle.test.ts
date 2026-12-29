import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { writeGoldenAtomically } from "./golden-write.ts";
import {
  decodeUtf8Strict,
  pythonOracleMode,
  readGolden,
  runPythonOracle,
} from "./python-oracle.ts";

const MISSING_ENV: NodeJS.ProcessEnv = { PATH: "/nonexistent" };

function makeStub(body: string): { env: NodeJS.ProcessEnv; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), "ao-py-"));
  const bin = join(dir, "python3");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(bin, 0o755);
  return { env: { PATH: dir }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

void test("pythonOracleMode skips only on exact AO_ALLOW_PYTHON=0", () => {
  assert.equal(pythonOracleMode({}), "run");
  for (const val of ["", "false", "1", "0 ", "00"]) {
    assert.equal(pythonOracleMode({ AO_ALLOW_PYTHON: val }), "run");
  }
  assert.equal(pythonOracleMode({ AO_ALLOW_PYTHON: "0" }), "skip");
});

void test("runPythonOracle throws clear error when python3 is missing and returns raw bytes", () => {
  assert.throws(
    () => runPythonOracle(["-c", "pass"], { env: MISSING_ENV }),
    /python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly/u,
  );
  const stub = makeStub(`printf 'ok\\n'`);
  try {
    assert.deepStrictEqual(runPythonOracle(["-"], { env: stub.env }), Buffer.from("ok\n"));
  } finally {
    stub.cleanup();
  }
});

void test("runPythonOracle kills a python3 that ignores SIGTERM at timeout", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-kill-"));
  const marker = join(dir, "finished");
  const slow = join(dir, "slow.cjs");
  writeFileSync(
    slow,
    `process.on("SIGTERM", () => {}); setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"), 2000);\n`,
  );
  const stub = makeStub(`exec "${process.execPath}" "${slow}"`);
  try {
    assert.throws(
      () => runPythonOracle(["-"], { env: stub.env, timeoutMs: 250 }),
      (error: NodeJS.ErrnoException & { signal?: string }) =>
        error.code === "ETIMEDOUT" && error.signal === "SIGKILL",
    );
    assert.equal(existsSync(marker), false);
  } finally {
    stub.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("readGolden rejects BOM, invalid UTF-8, host paths, and dates", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-gold-"));
  try {
    const file = join(dir, "fixture.json");
    assert.throws(
      () => decodeUtf8Strict(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("[]")])),
      /BOM/u,
    );
    assert.throws(() => decodeUtf8Strict(Buffer.from([0xff])), TypeError);
    writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("[]\n")]));
    assert.throws(() => readGolden(file), /BOM/u);
    for (const bad of [
      '["/home"]',
      '["/var"]',
      '["/tmp"]',
      '["/Users"]',
      '["config;/home/alice/file"]',
      '["</home/alice/a>"]',
      '["path->/opt/a"]',
      '["file://127.0.0.1/tmp/user"]',
      '["D:/workspace/local"]',
      '["/mnt/c/Users/alice/workspace"]',
      '["/run/user/1000/session"]',
      '["\\u002fhome/alice/a"]',
      '["2026\\u002d12-29"]',
      '["file://localhost/tmp/user"]',
      '["{path,/var/cache/user}"]',
      '["2026-12-29 05:54:26+00:00"]',
      '["date=2026-12-29"]',
    ]) {
      writeFileSync(file, `${bad}\n`);
      assert.throws(() => readGolden(file), /host path or date/u, bad);
    }
    for (const ok of ['["https://example.org/home/help"]', '["and/or"]', '["foo/home"]']) {
      writeFileSync(file, `${ok}\n`);
      assert.deepStrictEqual(readGolden(file), JSON.parse(ok));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("writeGoldenAtomically refuses symlinked ancestor directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-sym-"));
  try {
    const root = join(dir, "repo");
    const outside = join(dir, "outside");
    const sentinel = join(outside, "rank-notes.golden.json");
    mkdirSync(join(root, "engine", "src"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(sentinel, '["sentinel"]\n', "utf8");
    symlinkSync(outside, join(root, "engine", "src", "commands-routing"));
    const target = join(root, "engine", "src", "commands-routing", "rank-notes.golden.json");
    assert.throws(() => writeGoldenAtomically(target, '["new"]\n', root), /symlink/u);
    assert.equal(readFileSync(sentinel, "utf8"), '["sentinel"]\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("writeGoldenAtomically preserves previous golden and cleans temp on write failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-atom-"));
  try {
    const fixtures = join(dir, "fixtures");
    const target = join(fixtures, "sample.golden.json");
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(target, '["previous"]\n', "utf8");
    assert.throws(
      () =>
        writeGoldenAtomically(target, '["partial"]\n', dir, (fd) => {
          writeFileSync(fd, '["part', "utf8");
          throw Object.assign(new Error("EFBIG"), { code: "EFBIG" });
        }),
      /EFBIG/u,
    );
    assert.equal(readFileSync(target, "utf8"), '["previous"]\n');
    assert.deepStrictEqual(readdirSync(fixtures), ["sample.golden.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("no engine test imports regen-golden", () => {
  const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
  const grep = spawnSync(
    "git",
    ["grep", "-n", "-E", `from ['"][^'"]*regen-golden`, "--", "engine/**/*.test.ts"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(grep.stdout.trim(), "");
});

void test("writeGoldenAtomically normalizes dotdot paths and rejects non-regular targets", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-edge-"));
  try {
    const root = join(dir, "repo");
    const outside = join(dir, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(join(outside, "deep"), { recursive: true });
    writeFileSync(join(outside, "fixture.json"), '["outside-old"]\n', "utf8");
    symlinkSync(join(outside, "deep"), join(root, "hop"));
    writeGoldenAtomically(join(root, "hop", "..", "fixture.json"), '["repo-new"]\n', root);
    assert.equal(readFileSync(join(outside, "fixture.json"), "utf8"), '["outside-old"]\n');
    assert.equal(readFileSync(join(root, "fixture.json"), "utf8"), '["repo-new"]\n');

    const fifo = join(root, "pipe.json");
    if (spawnSync("mkfifo", [fifo]).status === 0) {
      assert.throws(() => writeGoldenAtomically(fifo, '["bad"]\n', root), /non-regular/u);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("writeGoldenAtomically reports both write and cleanup errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-clean-"));
  const fixtures = join(dir, "fixtures");
  const target = join(fixtures, "sample.golden.json");
  try {
    mkdirSync(fixtures, { recursive: true });
    writeFileSync(target, '["previous"]\n', "utf8");
    assert.throws(
      () =>
        writeGoldenAtomically(target, '["new"]\n', dir, () => {
          chmodSync(fixtures, 0o555);
          throw new Error("write-boom");
        }),
      (error: unknown) => error instanceof AggregateError && error.errors.length === 2,
    );
    chmodSync(fixtures, 0o755);
    assert.equal(readFileSync(target, "utf8"), '["previous"]\n');
  } finally {
    chmodSync(fixtures, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});
