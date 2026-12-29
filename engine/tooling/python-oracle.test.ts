import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { readOrUpdateGolden, runPythonOracle, runWithPythonOracle } from "./python-oracle.ts";

const MISSING: NodeJS.ProcessEnv = { PATH: "/nonexistent" };
const HELPER_URL = new URL("./python-oracle.ts", import.meta.url).href;
const PY3_OK = `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; printf 'ok\\n'`;

function stubDir(body: string): { dir: string; env: NodeJS.ProcessEnv; done(): void } {
  const dir = mkdtempSync(join(tmpdir(), "ao-py-"));
  const bin = join(dir, "python3");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(bin, 0o755);
  return { dir, env: { PATH: dir }, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function fakeCtx(): { skip(m: string): void; skipped: string[] } {
  const skipped: string[] = [];
  return { skipped, skip: (m) => skipped.push(m) };
}

function isolated(code: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    env,
    encoding: "utf8",
    timeout: 15_000,
  });
}

void test("runWithPythonOracle fails loudly without python3, skips only on AO_ALLOW_PYTHON=0, awaits async", async () => {
  const ctx = fakeCtx();
  await assert.rejects(
    () => runWithPythonOracle(ctx, () => undefined, MISSING),
    /python3 not found/u,
  );
  assert.deepStrictEqual(ctx.skipped, []);
  await runWithPythonOracle(ctx, () => undefined, { ...MISSING, AO_ALLOW_PYTHON: "0" });
  assert.deepStrictEqual(ctx.skipped, ["python oracle skipped: AO_ALLOW_PYTHON=0"]);
  const stub = stubDir(PY3_OK);
  try {
    await assert.rejects(
      () =>
        runWithPythonOracle(
          fakeCtx(),
          async () => {
            await delay(5);
            assert.fail("async boom");
          },
          stub.env,
        ),
      /async boom/u,
    );
  } finally {
    stub.done();
  }
});

void test("runPythonOracle streams 100k stdin and 300k stdout without truncation, enforces maxBytes, supports PATH=:", async () => {
  const echo = stubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; exec "${process.execPath}" -e 'const c=[]; process.stdin.on("data",d=>c.push(d)); process.stdin.on("end",()=>process.stdout.write(Buffer.concat(c)));'`,
  );
  const big = stubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; exec "${process.execPath}" -e 'process.stdout.write("x".repeat(300000)+"END")'`,
  );
  const prevCwd = process.cwd();
  try {
    process.chdir(echo.dir);
    const input = "a".repeat(100_000);
    assert.equal((await runPythonOracle(["-"], { env: { PATH: ":" }, input })).length, 100_000);
    process.chdir(prevCwd);
    const out = await runPythonOracle(["-"], { env: big.env });
    assert.equal(out.length, 300_003);
    assert.equal(out.subarray(-3).toString("utf8"), "END");
    await assert.rejects(
      () => runPythonOracle(["-"], { env: big.env, maxBytes: 100_000 }),
      /exceeded/u,
    );
  } finally {
    process.chdir(prevCwd);
    echo.done();
    big.done();
  }
});

void test("runPythonOracle kills process group on timeout in both probe and live runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-kill-"));
  const marker = join(dir, "survived");
  const child = join(dir, "child.cjs");
  writeFileSync(
    child,
    `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x"), 500);\n`,
  );
  const live = stubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi\n"${process.execPath}" "${child}" &\nwait`,
  );
  const probe = stubDir(`echo "Python 3.12.0"\n"${process.execPath}" "${child}" &\nexit 0`);
  try {
    await assert.rejects(
      () => runPythonOracle(["-"], { env: live.env, timeoutMs: 200 }),
      /timed out/u,
    );
    await assert.rejects(
      () => runPythonOracle(["-"], { env: probe.env, timeoutMs: 200 }),
      /timed out/u,
    );
    await delay(700);
    assert.equal(existsSync(marker), false);
  } finally {
    live.done();
    probe.done();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("runPythonOracle rejects non-3.x version and non-zero exit", async () => {
  const py2 = stubDir(`echo "Python 2.7.18"; exit 0`);
  const bad = stubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; echo "boom" >&2; exit 7`,
  );
  try {
    await assert.rejects(() => runPythonOracle(["-"], { env: py2.env }), /Python 3\.x/u);
    await assert.rejects(
      () => runPythonOracle(["-"], { env: bad.env }),
      /exited with status 7.*boom/u,
    );
  } finally {
    py2.done();
    bad.done();
  }
});

void test("readOrUpdateGolden enforces CI guard, symlinks, BOM preservation, serialized dates, and hygiene", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ao-gold-"));
  const bom = stubDir(
    `if [ "$1" = "--version" ]; then echo "Python 3.12.0"; exit 0; fi; exec "${process.execPath}" -e 'process.stdout.write(Buffer.concat([Buffer.from([0xef,0xbb,0xbf]), Buffer.from("ok\\n")]))'`,
  );
  const ok = stubDir(PY3_OK);
  try {
    const file = join(dir, "fixture.json");
    const dangling = join(dir, "dangling.json");
    const outside = join(dir, "outside");
    const parentLink = join(dir, "fixture-parent");
    writeFileSync(file, '["sentinel"]\n');
    symlinkSync(join(dir, "nonexistent"), dangling);
    symlinkSync(outside, parentLink);

    for (const ci of ["true", ""]) {
      await assert.rejects(
        () =>
          readOrUpdateGolden(
            file,
            { args: ["-"], format: "lines" },
            { env: { ...ok.env, CI: ci, UPDATE_GOLDEN: "1" }, validate: () => undefined },
          ),
        /forbidden when CI is set/u,
      );
    }

    const res = isolated(
      `import assert from "node:assert/strict";\n` +
        `import { readFileSync } from "node:fs";\n` +
        `import { readOrUpdateGolden } from ${JSON.stringify(HELPER_URL)};\n` +
        `await assert.rejects(() => readOrUpdateGolden(${JSON.stringify(dangling)}, { args: ["-"], format: "lines" }, { env: { PATH: ${JSON.stringify(ok.dir)}, UPDATE_GOLDEN: "1" }, validate: () => undefined }), /symlink/u);\n` +
        `await assert.rejects(() => readOrUpdateGolden(${JSON.stringify(join(parentLink, "f.json"))}, { args: ["-"], format: "lines" }, { env: { PATH: ${JSON.stringify(ok.dir)}, UPDATE_GOLDEN: "1" }, validate: () => undefined }), /symlink/u);\n` +
        `await assert.rejects(() => readOrUpdateGolden(${JSON.stringify(file)}, { args: ["-"], format: "lines" }, { env: { PATH: ${JSON.stringify(bom.dir)}, UPDATE_GOLDEN: "1" }, validate: (lines, raw) => { assert.ok(!raw.subarray(0,3).equals(Buffer.from([0xef,0xbb,0xbf]))); assert.deepStrictEqual(lines, ["ok"]); } }));\n` +
        `assert.equal(readFileSync(${JSON.stringify(file)}, "utf8"), '["sentinel"]\\n');\n`,
    );
    assert.equal(res.status, 0, res.stderr);

    const bad = [
      ["{path,/var/cache/user}"],
      ["file://localhost/tmp/user"],
      ["[/home/alice/result]"],
      ["started_2026-12-29T05:54:26Z"],
      [{ "/home/alice/secret": "ok" }],
      ["2026-12-29 05:54:26+00:00"],
    ];
    for (const v of bad) {
      writeFileSync(file, `${JSON.stringify(v)}\n`);
      await assert.rejects(
        () =>
          readOrUpdateGolden(
            file,
            { args: ["-"], format: "lines" },
            { env: MISSING, validate: () => undefined },
          ),
        /host path or date/u,
      );
    }
    writeFileSync(file, '["https://example.org/home/help","/var/cache/synthetic"]\n');
    const loaded = await readOrUpdateGolden<string[]>(
      file,
      { args: ["-"], format: "lines" },
      {
        env: MISSING,
        allow: [{ value: "/var/cache/synthetic", reason: "synthetic fixture value" }],
        validate: () => undefined,
      },
    );
    assert.equal(loaded.length, 2);
  } finally {
    bom.done();
    ok.done();
    rmSync(dir, { recursive: true, force: true });
  }
});
