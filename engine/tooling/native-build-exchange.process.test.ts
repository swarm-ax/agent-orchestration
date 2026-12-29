import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { atomicExchange, exchangeFailure, registerExchange } from "../src/atomic-exchange.ts";
import { compileExchange } from "./native-build-exchange.ts";

await test("exchange refuses unavailable or corrupt helpers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "test-exchange-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = join(dir, "a"),
    b = join(dir, "b");
  mkdirSync(a);
  writeFileSync(b, "data");
  assert.equal(atomicExchange(a, b).code, "ENOSYS");
  for (const code of ["ENOSYS", "EINVAL", "EOPNOTSUPP", "ENOTSUP"]) {
    const failure = exchangeFailure(3, `errno=95 (${code})`);
    assert.equal(failure.kind, "unsupported");
    assert.equal(failure.code, code);
  }
  if (process.platform === "linux" && ["arm64", "x64"].includes(process.arch)) {
    registerExchange(
      process.arch,
      Buffer.from("#!/bin/sh\nexit 0").toString("base64"),
      "0".repeat(64),
    );
    assert.equal(atomicExchange(a, b).code, "DIGEST_MISMATCH");
  }
  assert.ok(statSync(a).isDirectory());
  assert.equal(readFileSync(b, "utf8"), "data");
});

await test("static Linux helper exchanges inodes and rejects malformed arguments", (t) => {
  if (process.platform !== "linux" || !["arm64", "x64"].includes(process.arch)) {
    registerExchange("x64", "invalid", "invalid");
    assert.equal(atomicExchange("/a", "/b").code, "ENOSYS");
    return;
  }
  const zig = spawnSync("zig", ["version"], { encoding: "utf8" });
  if (zig.status !== 0 || zig.stdout.trim() !== "0.16.0") {
    assert.throws(() => compileExchange("x64"), /zig/u);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "test-exchange-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = join(dir, "dir"),
    b = join(dir, "file"),
    bin = join(dir, "bin");
  mkdirSync(a);
  writeFileSync(b, "data");
  for (const arch of ["x64", "arm64"] as const) {
    const { base64, sha256 } = compileExchange(arch);
    registerExchange(arch, base64, sha256);
    if (arch === process.arch) writeFileSync(bin, Buffer.from(base64, "base64"), { mode: 0o700 });
  }
  const inodes = () => [statSync(a).ino, statSync(b).ino];
  const original = inodes();
  for (const args of [[], [a], [a, b, b], ["relative", b], [a + "/../dir", b], [a, a]])
    assert.equal(spawnSync(bin, args).status, 2);
  assert.equal(atomicExchange(a, b + "missing").code, "ENOENT");
  assert.deepEqual(inodes(), original);
  for (const name of ["lock-fff", ".sweep.lock"]) {
    const file = join(a, name);
    const args = ["--scan", a, name];
    assert.equal(spawnSync(bin, args).status, 1);
    writeFileSync(file, "", { flag: "wx" });
    assert.equal(spawnSync(bin, args).status, 0);
    assert.equal(spawnSync("/usr/bin/flock", [file, bin, ...args]).status, 4);
    writeFileSync(file, "foreign");
    assert.equal(spawnSync(bin, args).status, 1);
    rmSync(file);
  }
  assert.equal(spawnSync(bin, ["--scan", a, "../lock-fff"]).status, 2);
  for (const files of [[], ["one", "two"]]) {
    for (const name of files) writeFileSync(join(a, name), name);
    assert.equal(atomicExchange(a, b).ok, true);
    assert.deepEqual(inodes(), [...original].reverse());
    assert.equal(readFileSync(a, "utf8"), "data");
    for (const name of files) assert.equal(readFileSync(join(b, name), "utf8"), name);
    assert.equal(atomicExchange(a, b).ok, true);
    assert.deepEqual(inodes(), original);
  }
});
