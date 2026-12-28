import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Boot } from "./boot.ts";
import type { FileStamp, Manifest } from "./cursor.ts";
import {
  buildInProcessGeneration,
  openInProcessProjection,
  queryInProcessProjection,
  refreshInProcessProjection,
} from "./in-process.ts";
import { acquireLockDb, deadline } from "./locks.ts";

const TEST_BOOT: Boot = { kind: "linux", value: "12345678-1234-1234-1234-123456789abc" };
const GEN = "00000000000000000000000000000001";
const GEN2 = "00000000000000000000000000000002";
const FAST_SETTINGS = { timeout: 200, min: 5, max: 20 };

function stamp(ledger: string, suffix = ""): FileStamp {
  const s = lstatSync(ledger + suffix, { bigint: true });
  return {
    suffix,
    dev: String(s.dev),
    ino: String(s.ino),
    size: Number(s.size),
    stamp: `${s.mtimeNs}:${s.ctimeNs}`,
  };
}

function setupFixture() {
  const root = mkdtempSync(join(tmpdir(), "in-process-"));
  const cacheDir = join(root, "cache");
  mkdirSync(cacheDir, { mode: 0o700 });
  const ledger = join(root, "ledger.jsonl");
  const line = `${JSON.stringify({ event: "handback-receipt", ref: "item-1", ts: "2026-01-01T00:00:00Z" })}\n`;
  writeFileSync(ledger, line, { mode: 0o600 });
  return { root, cacheDir, ledger, files: () => [stamp(ledger)] as Manifest };
}

function writePointer(cacheDir: string, generation: string, boot: Boot = TEST_BOOT): void {
  const ptr = join(cacheDir, "current");
  writeFileSync(ptr, JSON.stringify({ schema: 1, generation, boot }), { mode: 0o600 });
}

void test("in-process module imports zero subprocess or socket modules", () => {
  const source = readFileSync(new URL("./in-process.ts", import.meta.url), "utf8");
  for (const mod of ["node:child_process", "node:net", "node:http", "node:https", "node:dgram"]) {
    assert.equal(source.includes(mod), false);
  }
});

void test("build, query (read-only and refresh), and zero-row queries work synchronously", (t) => {
  const fx = setupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));

  const built = buildInProcessGeneration({
    ledger: fx.ledger,
    cacheDir: fx.cacheDir,
    files: fx.files(),
    generation: GEN,
    boot: TEST_BOOT,
    settings: FAST_SETTINGS,
  });
  assert.equal(built.status, "ok");
  writePointer(fx.cacheDir, GEN);

  const ro = queryInProcessProjection(
    {
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
      refresh: false,
    },
    { kind: "ref", key: "item-1" },
  );
  assert.equal(ro.status, "ok");
  assert.equal(ro.meta.generation, GEN);
  const roRows = ro.value.rows as { bytes: string }[];
  assert.equal(roRows.length, 1);
  const firstRo = roRows[0];
  assert.ok(firstRo !== undefined);
  assert.equal(
    (JSON.parse(Buffer.from(firstRo.bytes, "base64").toString("utf8")) as { ref?: string }).ref,
    "item-1",
  );

  appendFileSync(
    fx.ledger,
    `${JSON.stringify({ event: "handback-receipt", ref: "item-2", ts: "2026-01-01T00:01:00Z" })}\n`,
  );

  const stale = queryInProcessProjection(
    {
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
      refresh: false,
    },
    { kind: "ref", key: "item-2" },
  );
  assert.equal(stale.status, "defer");
  assert.equal(stale.reason, "stale");

  const refreshed = queryInProcessProjection(
    {
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    },
    { kind: "ref", key: "item-2" },
  );
  assert.equal(refreshed.status, "ok");
  assert.equal(refreshed.value.scanned, 1);
  const rows = refreshed.value.rows as { bytes: string }[];
  assert.equal(rows.length, 1);
  const firstRow = rows[0];
  assert.ok(firstRow !== undefined);
  assert.equal(
    (JSON.parse(Buffer.from(firstRow.bytes, "base64").toString("utf8")) as { ref?: string }).ref,
    "item-2",
  );

  const onlyRefresh = refreshInProcessProjection({
    ledger: fx.ledger,
    cacheDir: fx.cacheDir,
    files: fx.files(),
    boot: TEST_BOOT,
    settings: FAST_SETTINGS,
  });
  assert.equal(onlyRefresh.status, "ok");
  assert.equal(onlyRefresh.value.rows, 0);
});

void test("locks and handles are released on normal and error paths, and contention defers busy", (t) => {
  const fx = setupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));

  const built = buildInProcessGeneration({
    ledger: fx.ledger,
    cacheDir: fx.cacheDir,
    files: fx.files(),
    generation: GEN,
    boot: TEST_BOOT,
    settings: FAST_SETTINGS,
  });
  assert.equal(built.status, "ok");
  writePointer(fx.cacheDir, GEN);

  const failed = openInProcessProjection(
    {
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    },
    () => {
      throw new Error("boom inside callback");
    },
  );
  assert.equal(failed.status, "defer");
  assert.equal(failed.reason, "io_error");
  assert.ok(failed.detail.includes("boom inside callback"));

  const lock = acquireLockDb(`${fx.ledger}.lock.sqlite`, { limit: deadline(FAST_SETTINGS) });
  try {
    const busyResult = queryInProcessProjection(
      {
        ledger: fx.ledger,
        cacheDir: fx.cacheDir,
        files: fx.files(),
        boot: TEST_BOOT,
        settings: { timeout: 60, min: 5, max: 15 },
      },
      { kind: "ref", key: "item-1" },
    );
    assert.equal(busyResult.status, "defer");
    assert.equal(busyResult.reason, "busy");
    assert.equal(busyResult.busy, true);
  } finally {
    lock.release();
  }

  const afterRelease = openInProcessProjection(
    {
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    },
    (db) => db.prepare("SELECT COUNT(*) AS n FROM meta").get()?.n,
  );
  assert.equal(afterRelease.status, "ok");
  assert.equal(afterRelease.value, 1);
});

void test("missing, empty, unsafe, corrupt, and boot-mismatched projections defer cleanly", (t) => {
  const fx = setupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const base = {
    ledger: fx.ledger,
    cacheDir: fx.cacheDir,
    files: fx.files(),
    boot: TEST_BOOT,
    settings: FAST_SETTINGS,
  };

  const noBoot = openInProcessProjection({ ...base, boot: null }, () => 1);
  assert.equal(noBoot.status, "defer");
  assert.equal(noBoot.reason, "boot_unavailable");

  const missingPtr = openInProcessProjection(base, () => 1);
  assert.equal(missingPtr.status, "defer");
  assert.equal(missingPtr.reason, "missing");

  const ptrPath = join(fx.cacheDir, "current");
  writeFileSync(ptrPath, "", { mode: 0o600 });
  const emptyPtr = openInProcessProjection(base, () => 1);
  assert.equal(emptyPtr.status, "defer");
  assert.equal(emptyPtr.reason, "empty");

  chmodSync(ptrPath, 0o644);
  const unsafePtr = openInProcessProjection(base, () => 1);
  assert.equal(unsafePtr.status, "defer");
  assert.equal(unsafePtr.reason, "unsafe_cache");
  chmodSync(ptrPath, 0o600);

  writeFileSync(ptrPath, "{not-json", { mode: 0o600 });
  const corruptPtr = openInProcessProjection(base, () => 1);
  assert.equal(corruptPtr.status, "defer");
  assert.equal(corruptPtr.reason, "rebuild");

  writePointer(fx.cacheDir, GEN, { kind: "linux", value: "00000000-0000-0000-0000-000000000000" });
  const bootMismatch = openInProcessProjection(base, () => 1);
  assert.equal(bootMismatch.status, "defer");
  assert.equal(bootMismatch.reason, "boot_mismatch");

  writePointer(fx.cacheDir, GEN, TEST_BOOT);
  const missingDb = openInProcessProjection(base, () => 1);
  assert.equal(missingDb.status, "defer");
  assert.equal(missingDb.reason, "missing");

  const dbPath = join(fx.cacheDir, `${GEN}.sqlite`);
  writeFileSync(dbPath, "", { mode: 0o600 });
  const emptyDb = openInProcessProjection(base, () => 1);
  assert.equal(emptyDb.status, "defer");
  assert.equal(emptyDb.reason, "empty");
});

void test("F1: omitted boot on darwin defers boot_unavailable without subprocess import", (t) => {
  const fx = setupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));

  for (const name of ["./in-process.ts", "./in-process-guards.ts"]) {
    const source = readFileSync(new URL(name, import.meta.url), "utf8");
    assert.equal(source.includes("hostBoot"), false);
    assert.equal(source.includes("sysctl"), false);
    assert.equal(source.includes("node:child_process"), false);
  }

  const original = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  try {
    const result = openInProcessProjection(
      {
        ledger: fx.ledger,
        cacheDir: fx.cacheDir,
        files: fx.files(),
        settings: FAST_SETTINGS,
      },
      () => 1,
    );
    assert.equal(result.status, "defer");
    assert.equal(result.reason, "boot_unavailable");
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
  }
});

void test("F2: current changing before lock acquisition opens the new generation", async (t) => {
  const fx = setupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));

  assert.equal(
    buildInProcessGeneration({
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      generation: GEN,
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    }).status,
    "ok",
  );
  assert.equal(
    buildInProcessGeneration({
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      generation: GEN2,
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    }).status,
    "ok",
  );
  writePointer(fx.cacheDir, GEN);

  const locksUrl = new URL("./locks.ts", import.meta.url).href;
  const script = `
    import { writeFileSync } from "node:fs";
    import { acquireLockDb, deadline } from ${JSON.stringify(locksUrl)};
    const [lockPath, ptrPath, payload] = process.argv.slice(1);
    const lock = acquireLockDb(lockPath, { limit: deadline({ timeout: 500, min: 5, max: 15 }) });
    process.stdout.write("READY\\n");
    setTimeout(() => {
      writeFileSync(ptrPath, payload, { mode: 0o600 });
      process.stdout.write(\`UPDATED:\${Date.now()}\\n\`);
      lock.release();
    }, 250);
  `;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      script,
      `${fx.ledger}.lock.sqlite`,
      join(fx.cacheDir, "current"),
      JSON.stringify({ schema: 1, generation: GEN2, boot: TEST_BOOT }),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );

  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
  });

  let updatedAt = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (line.startsWith("UPDATED:")) updatedAt = Number(line.slice("UPDATED:".length));
    }
  });

  const beforeOpen = Date.now();
  const result = openInProcessProjection(
    {
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      boot: TEST_BOOT,
      settings: { timeout: 1500, min: 5, max: 15 },
    },
    (db, session) => ({
      generation: session.generation,
      count: db.prepare("SELECT COUNT(*) AS n FROM meta").get()?.n,
    }),
  );

  const exitCode = await new Promise<number | null>((resolve) => child.once("close", resolve));
  assert.equal(exitCode, 0);
  assert.ok(updatedAt >= beforeOpen, `expected update (${updatedAt}) after open (${beforeOpen})`);
  assert.equal(result.status, "ok");
  assert.equal(result.meta.generation, GEN2);
  assert.equal(result.value.generation, GEN2);
  assert.equal(result.value.count, 1);
});

void test("F3: cacheDir with mode 0755 defers unsafe_cache even when files are 0600", (t) => {
  const fx = setupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));

  assert.equal(
    buildInProcessGeneration({
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      generation: GEN,
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    }).status,
    "ok",
  );
  writePointer(fx.cacheDir, GEN);
  chmodSync(join(fx.cacheDir, "current"), 0o600);
  chmodSync(join(fx.cacheDir, `${GEN}.sqlite`), 0o600);
  chmodSync(fx.cacheDir, 0o755);

  try {
    const result = openInProcessProjection(
      {
        ledger: fx.ledger,
        cacheDir: fx.cacheDir,
        files: fx.files(),
        boot: TEST_BOOT,
        settings: FAST_SETTINGS,
      },
      () => 1,
    );
    assert.equal(result.status, "defer");
    assert.equal(result.reason, "unsafe_cache");
  } finally {
    chmodSync(fx.cacheDir, 0o700);
  }
});

void test("F4: async callback is rejected synchronously and does not return ok", async (t) => {
  const fx = setupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));

  assert.equal(
    buildInProcessGeneration({
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      generation: GEN,
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    }).status,
    "ok",
  );
  writePointer(fx.cacheDir, GEN);

  const result = openInProcessProjection(
    {
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    },
    // @ts-expect-error -- async callback must be rejected at compile time and runtime
    async (db) => {
      await Promise.resolve();
      return db.prepare("SELECT COUNT(*) AS n FROM meta").get()?.n;
    },
  );
  assert.equal(result.status, "defer");
  assert.equal(result.reason, "io_error");
  assert.ok(result.detail.includes("Async callback is not supported"));
  await Promise.resolve();
});

void test("F5: lock file with mode 0644 defers unsafe_cache", (t) => {
  const fx = setupFixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));

  const lockPath = `${fx.ledger}.lock.sqlite`;
  writeFileSync(lockPath, "");
  chmodSync(lockPath, 0o644);

  const openResult = openInProcessProjection(
    {
      ledger: fx.ledger,
      cacheDir: fx.cacheDir,
      files: fx.files(),
      boot: TEST_BOOT,
      settings: FAST_SETTINGS,
    },
    () => 1,
  );
  assert.equal(openResult.status, "defer");
  assert.equal(openResult.reason, "unsafe_cache");

  chmodSync(lockPath, 0o600);
  const rebuildLockPath = `${fx.ledger}.rebuild.lock.sqlite`;
  writeFileSync(rebuildLockPath, "");
  chmodSync(rebuildLockPath, 0o644);

  const buildResult = buildInProcessGeneration({
    ledger: fx.ledger,
    cacheDir: fx.cacheDir,
    files: fx.files(),
    generation: GEN,
    boot: TEST_BOOT,
    settings: FAST_SETTINGS,
  });
  assert.equal(buildResult.status, "defer");
  assert.equal(buildResult.reason, "unsafe_cache");
});
