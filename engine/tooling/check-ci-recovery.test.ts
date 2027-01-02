import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { checkCiRecovery, checkFileParity } from "./check-ci-recovery.ts";

const PAIRS = [
  [
    "engine/node_modules/@swarm-ax/swarmready/dist/ci-recovery/classifier.js",
    ".github/swarmready/ci-recovery/classifier.js",
  ],
  [
    "engine/node_modules/@swarm-ax/swarmready/dist/ci-recovery/github.js",
    ".github/swarmready/ci-recovery/github.js",
  ],
  ["engine/node_modules/@swarm-ax/swarmready/LICENSE", ".github/swarmready/ci-recovery/LICENSE"],
] as const;

function writeFixtureFile(root: string, relPath: string, content: Buffer | string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function makeFixtureRepo(contractBody = "process.exit(0);\n"): string {
  const root = mkdtempSync(join(tmpdir(), "check-ci-recovery-"));
  for (const [source, vendored] of PAIRS) {
    const content = Buffer.from(`fixture-content:${source}\n`, "utf8");
    writeFixtureFile(root, source, content);
    writeFixtureFile(root, vendored, content);
  }
  writeFixtureFile(root, ".github/swarmready/ci-recovery/contract.test.mjs", contractBody);
  return root;
}

void test("checkCiRecovery passes when all vendored files match and contract succeeds", (t) => {
  const root = makeFixtureRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.doesNotThrow(() => checkCiRecovery({ repoRoot: root }));
});

void test("checkCiRecovery fails closed when any vendored file differs by one byte", (t) => {
  for (const [, vendored] of PAIRS) {
    const root = makeFixtureRepo();
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const target = join(root, vendored);
    const original = Buffer.from(`fixture-content:${vendored}\n`, "utf8");
    original[0] = (original[0] ?? 0) ^ 0xff;
    writeFileSync(target, original);

    assert.throws(
      () => checkCiRecovery({ repoRoot: root }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(vendored.replaceAll(".", "\\."), "u"));
        return true;
      },
    );
  }
});

void test("checkCiRecovery fails closed when a package or vendored file is missing", (t) => {
  for (const [source, vendored] of PAIRS) {
    for (const missingPath of [source, vendored]) {
      const root = makeFixtureRepo();
      t.after(() => rmSync(root, { recursive: true, force: true }));
      rmSync(join(root, missingPath));

      assert.throws(
        () => checkCiRecovery({ repoRoot: root }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, new RegExp(missingPath.replaceAll(".", "\\."), "u"));
          return true;
        },
      );
    }
  }
});

void test("checkCiRecovery fails closed when contract script exits non-zero, errors, or is signaled", (t) => {
  const failingRoot = makeFixtureRepo("process.exit(1);\n");
  t.after(() => rmSync(failingRoot, { recursive: true, force: true }));
  assert.throws(() => checkCiRecovery({ repoRoot: failingRoot }), /contract\.test\.mjs/u);

  const okRoot = makeFixtureRepo();
  t.after(() => rmSync(okRoot, { recursive: true, force: true }));
  assert.throws(
    () =>
      checkCiRecovery({
        repoRoot: okRoot,
        runContract: () => ({ status: null, signal: "SIGTERM" }),
      }),
    /SIGTERM/u,
  );
  assert.throws(
    () =>
      checkCiRecovery({
        repoRoot: okRoot,
        runContract: () => ({ status: null, signal: null, error: new Error("ENOENT") }),
      }),
    /ENOENT/u,
  );
});

void test("checkFileParity verifies exact byte equality and reports missing or differing files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "check-file-parity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const source = join(root, "source.bin");
  const vendored = join(root, "vendored.bin");
  writeFileSync(source, Buffer.from([0x00, 0x01, 0x02]));
  writeFileSync(vendored, Buffer.from([0x00, 0x01, 0x02]));
  assert.doesNotThrow(() => checkFileParity(source, vendored));

  writeFileSync(vendored, Buffer.from([0x00, 0x01, 0x03]));
  assert.throws(() => checkFileParity(source, vendored), /vendored\.bin/u);

  rmSync(source);
  assert.throws(() => checkFileParity(source, vendored), /source\.bin/u);
});
