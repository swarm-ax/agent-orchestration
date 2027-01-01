import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { constants, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { writeCommandGate } from "./command-gate.ts";
import { runLedgerMutation } from "./entry.ts";

const ARGV = [
  "--event",
  "friction",
  "--repo",
  "orchard",
  "--ref",
  "fixture",
  "--note",
  "slow",
  "--now",
  "2026-01-01T00:00:00+00:00",
];

function sandbox() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "ledger-create-"));
  const ledger = join(dir, "ledger.jsonl");
  const assetsPath = join(dir, "assets.yaml");
  const env = {
    HOME: dir,
    PATH: process.env.PATH,
    AO_HOST_ID: "h",
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
  };
  const input = { cwd: dir, env, assetsPath, skillVersion: "1.0.0" };
  resetWrite();
  return { dir, ledger, input, run: () => runLedgerMutation("log", ARGV, input) };
}

test.afterEach(() => {
  resetWrite();
  mock.restoreAll();
  syncBuiltinESMExports();
});

await test("a directory sync failure after creation blocks fallback before the first byte", () => {
  const box = sandbox();
  try {
    const sync = fs.fsyncSync;
    mock.method(fs, "fsyncSync", (fd: number) => {
      if (fs.fstatSync(fd).isDirectory())
        throw Object.assign(new Error("sync failed"), { code: "EIO" });
      sync(fd);
    });
    syncBuiltinESMExports();
    assert.equal(box.run().status, "defer");
    assert.equal(readFileSync(box.ledger, "utf8"), "");
    assert.equal(writeGuard(["log", ...ARGV])?.includes(box.ledger), true);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("a killed writer at the marked create boundary leaves no ledger and releases its lock", () => {
  const box = sandbox();
  try {
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { appendLine, ROTATE_BYTES } from "./store.ts";
      import { writeGuard } from "../../slice-router/wrote.ts";
      const path = process.argv[1], original = fs.openSync;
      fs.openSync = (file, flags, ...rest) => {
        if (file === path) {
          fs.writeSync(1, JSON.stringify([Boolean(flags & fs.constants.O_CREAT),
            Boolean(writeGuard(["log"])?.includes(path))]) + "\\n");
          if (flags & fs.constants.O_CREAT) process.kill(process.pid, "SIGKILL");
        }
        return original(file, flags, ...rest);
      };
      syncBuiltinESMExports();
      appendLine(path, "row", false, undefined, undefined, ROTATE_BYTES);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, box.ledger], {
      cwd: import.meta.dirname,
      env: { HOME: box.dir, PATH: process.env.PATH },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.equal(child.stdout, "[false,false]\n[true,true]\n");
    assert.ok(!fs.existsSync(box.ledger));
    assert.equal(box.run().status, "handled");
    assert.equal(readFileSync(box.ledger, "utf8").split("\n").filter(Boolean).length, 1);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("command gate marks the ledger before its create syscall", () => {
  const box = sandbox();
  try {
    const marks: boolean[] = [];
    const open = fs.openSync;
    mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      const [file, flags] = args;
      if (file === box.ledger && (Number(flags) & constants.O_CREAT) !== 0)
        marks.push(Boolean(writeGuard(["surface"])?.includes(box.ledger)));
      return open(...args);
    });
    syncBuiltinESMExports();
    writeCommandGate(box.input, box.ledger, {
      gate: "surface",
      label: "fixture",
      root: box.dir,
      repo: "orchard",
      now: "2026-01-01T00:00:00+00:00",
      inputs: null,
      hold: { reason: "conversation-approval" },
    });
    assert.deepEqual(marks, [true]);
    assert.ok(fs.statSync(box.ledger).size > 0);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
