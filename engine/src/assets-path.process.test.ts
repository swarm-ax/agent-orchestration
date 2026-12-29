import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";

const assetsPathUrl = pathToFileURL(resolve(import.meta.dirname, "assets-path.ts")).href;
const durabilityOn = "preferences:\n  daemon:\n    durability: on\n";
const durabilityOff = "preferences:\n  daemon:\n    durability: off\n";

type ProbeResult = {
  result: { state: "on" | "off" } | { state: "error"; reason: string };
  swapped: boolean;
  fdBefore: number | null;
  fdAfter: number | null;
};

function runRaceProbe(
  target: string,
  swapCode: string,
  timeoutMs = PROCESS_HANG_TIMEOUT_MS,
): ProbeResult {
  const script = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { readDurability } from ${JSON.stringify(assetsPathUrl)};

const target = ${JSON.stringify(target)};
const origOpen = fs.openSync;
let swapped = false;
fs.openSync = function (p, ...rest) {
  if (!swapped && String(p) === target) {
    swapped = true;
    ${swapCode}
  }
  return origOpen.call(this, p, ...rest);
};
syncBuiltinESMExports();
const countFds = () => (fs.existsSync("/proc/self/fd") ? fs.readdirSync("/proc/self/fd").length : null);
const fdBefore = countFds();
const result = readDurability(target);
const fdAfter = countFds();
process.stdout.write(JSON.stringify({ result, swapped, fdBefore, fdAfter }));
`;
  const proc = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  assert.equal(
    proc.error,
    undefined,
    `probe errored (signal=${String(proc.signal)}): ${String(proc.error?.message)} ${proc.stderr}`,
  );
  assert.equal(proc.status, 0, `probe exited ${String(proc.status)}: ${proc.stderr}`);
  return JSON.parse(proc.stdout) as ProbeResult;
}

await test("R2: readRegularFile descriptor guards hold when path changes between statSync and openSync", async (t) => {
  await t.test("FIFO swap fails closed without blocking and leaks no fd", (st) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-r2-fifo-"));
    st.after(() => rmSync(dir, { recursive: true, force: true }));
    const target = join(dir, "assets.yaml");
    const fifo = join(dir, "pipe.fifo");
    writeFileSync(target, durabilityOn);
    const mk = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    assert.equal(mk.status, 0, mk.stderr);
    const out = runRaceProbe(
      target,
      `fs.unlinkSync(target); fs.renameSync(${JSON.stringify(fifo)}, target);`,
      // timeout-contract: O_NONBLOCK must return from FIFO open without blocking.
      8_000,
    );
    assert.equal(out.swapped, true);
    assert.equal(out.result.state, "error", JSON.stringify(out.result));
    if (out.fdBefore !== null) assert.equal(out.fdAfter, out.fdBefore);
  });

  await t.test("directory swap fails closed and leaks no fd", (st) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-r2-dir-"));
    st.after(() => rmSync(dir, { recursive: true, force: true }));
    const target = join(dir, "assets.yaml");
    writeFileSync(target, durabilityOn);
    const out = runRaceProbe(target, "fs.unlinkSync(target); fs.mkdirSync(target);");
    assert.equal(out.swapped, true);
    assert.equal(out.result.state, "error", JSON.stringify(out.result));
    if (out.fdBefore !== null) assert.equal(out.fdAfter, out.fdBefore);
  });

  await t.test("disappearing file (ENOENT) returns off", (st) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-r2-enoent-"));
    st.after(() => rmSync(dir, { recursive: true, force: true }));
    const target = join(dir, "assets.yaml");
    writeFileSync(target, durabilityOn);
    const out = runRaceProbe(target, "fs.unlinkSync(target);");
    assert.equal(out.swapped, true);
    assert.deepEqual(out.result, { state: "off" });
    if (out.fdBefore !== null) assert.equal(out.fdAfter, out.fdBefore);
  });

  await t.test("file growing above 1 MiB after statSync fails closed and leaks no fd", (st) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-r2-size-"));
    st.after(() => rmSync(dir, { recursive: true, force: true }));
    const target = join(dir, "assets.yaml");
    const big = join(dir, "big.yaml");
    writeFileSync(target, durabilityOn);
    writeFileSync(big, `${durabilityOn}# ${"a".repeat(1_048_600)}\n`);
    const out = runRaceProbe(target, `fs.renameSync(${JSON.stringify(big)}, target);`);
    assert.equal(out.swapped, true);
    assert.equal(out.result.state, "error", JSON.stringify(out.result));
    if (out.fdBefore !== null) assert.equal(out.fdAfter, out.fdBefore);
  });

  await t.test("repeated successful and failing reads keep /proc/self/fd count stable", (st) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-r2-fd-"));
    st.after(() => rmSync(dir, { recursive: true, force: true }));
    const onFile = join(dir, "on.yaml");
    const offFile = join(dir, "off.yaml");
    const badFile = join(dir, "bad.yaml");
    writeFileSync(onFile, durabilityOn);
    writeFileSync(offFile, durabilityOff);
    writeFileSync(badFile, "- a\n");
    const fdDir = existsSync("/proc/self/fd")
      ? "/proc/self/fd"
      : existsSync("/dev/fd")
        ? "/dev/fd"
        : null;
    const script = `
import fs from "node:fs";
import { readDurability } from ${JSON.stringify(assetsPathUrl)};

const fdDir = ${JSON.stringify(fdDir)};
const countFds = () => (fdDir === null ? null : fs.readdirSync(fdDir).length);
const before = countFds();
const states = [
  readDurability(${JSON.stringify(onFile)}).state,
  readDurability(${JSON.stringify(offFile)}).state,
  readDurability(${JSON.stringify(badFile)}).state,
  readDurability(${JSON.stringify(onFile)}).state,
  readDurability(${JSON.stringify(offFile)}).state,
];
const after = countFds();
process.stdout.write(JSON.stringify({ before, after, states }));
`;
    const proc = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(proc.status, 0, proc.stderr);
    const out = JSON.parse(proc.stdout) as {
      before: number | null;
      after: number | null;
      states: string[];
    };
    assert.deepEqual(out.states, ["on", "off", "error", "on", "off"]);
    if (out.before !== null)
      assert.equal(
        out.after,
        out.before,
        `fd leak detected: before=${String(out.before)} after=${String(out.after)}`,
      );
  });
});
