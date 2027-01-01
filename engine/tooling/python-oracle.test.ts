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
import { PROCESS_HANG_TIMEOUT_MS } from "./process-timeout.fixture.ts";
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
    (error: NodeJS.ErrnoException & { cause?: unknown }) =>
      /python3 not found; set AO_ALLOW_PYTHON=0 to skip the live oracle explicitly/u.test(
        error.message,
      ) &&
      error.code === "ENOENT" &&
      error.cause !== undefined,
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
      () => runPythonOracle(["-"], { env: stub.env, timeoutMs: 250 }), // timeout-contract: expect SIGKILL when the oracle ignores SIGTERM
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
      JSON.stringify([`${"/dev"}/shm/agent-473/run`]),
      '["/proc/17947/cwd"]',
      '["/sys/fs/cgroup/ci"]',
      '["/srv/agent/cache"]',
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

const REGEN_IMPORT_RE =
  /(?:\b(?:import|export)\s+(?:[^;"']*?\s+from\s+)?|\b(?:import|require)\s*\(\s*)["'`][^"'`]*regen-golden[^"'`]*["'`]/u;

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

void test("no engine source or test file imports regen-golden", () => {
  for (const sample of [
    `import { x } from "./regen-golden.ts";`,
    `import "./regen-golden.ts";`,
    `export { x } from "./regen-golden.ts";`,
    `await import("./regen-golden.ts");`,
    `require("./regen-golden.ts");`,
  ]) {
    assert.ok(REGEN_IMPORT_RE.test(sample), `expected guard to catch: ${sample}`);
  }
  const engineRoot = fileURLToPath(new URL("..", import.meta.url));
  const files = [
    ...walkTsFiles(join(engineRoot, "src")),
    ...walkTsFiles(join(engineRoot, "tooling")),
  ].filter((f) => !f.endsWith("/regen-golden.ts") && !f.endsWith("/python-oracle.test.ts"));
  assert.ok(files.length > 0, "expected to scan engine TypeScript files");
  const hits = files.filter((f) => REGEN_IMPORT_RE.test(readFileSync(f, "utf8")));
  assert.deepStrictEqual(hits, []);
});

void test("regen-golden CLI refuses CI=true and CI= without python3", () => {
  const engineRoot = fileURLToPath(new URL("..", import.meta.url));
  const golden = join(engineRoot, "src/commands-routing/fixtures/rank-notes.golden.json");
  const before = readFileSync(golden);
  for (const ci of ["true", ""]) {
    const res = spawnSync(process.execPath, ["tooling/regen-golden.ts", "rank-notes"], {
      cwd: engineRoot,
      env: { CI: ci, PATH: "/nonexistent" },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.notEqual(res.status, 0, `expected non-zero exit for CI=${JSON.stringify(ci)}`);
    assert.match(res.stderr, /forbidden when CI is set/u);
  }
  assert.deepStrictEqual(readFileSync(golden), before);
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
    writeGoldenAtomically(`${root}/hop/../fixture.json`, '["repo-new"]\n', root);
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
