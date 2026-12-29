import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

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
    writeFileSync(file, '["https://example.org/home/help"]\n');
    assert.deepStrictEqual(readGolden(file), ["https://example.org/home/help"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
