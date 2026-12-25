import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

// The port must read the environment the way Python does, and decide that before it creates
// anything: the time zone (TZ unset is the host zone, TZ="" is UTC). It runs no python3.
const TOKEN = "tok_en-Secret0123456789abcdef";
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const STEM = sha("ci-runners").slice(0, 32);
const R = ["--resource", "ci-runners"];
const ACQ = ["acquire", ...R, "--owner", "me", "--operation", "restart pool"];
const LEASE =
  JSON.stringify({
    owner: "thread-1",
    operation: "restart pool",
    fingerprint: null,
    token_sha256: sha(TOKEN),
    acquired_at: "2026-01-01T00:00:00+00:00",
    expires_at: "2999-01-01T00:00:00+00:00",
  }) + "\n";
const realPath = process.env.PATH ?? "/usr/bin:/bin";

function withProcessEnv<T>(name: "TZ" | "PATH", value: string | undefined, work: () => T): T {
  const kept = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return work();
  } finally {
    if (kept === undefined) delete process.env[name];
    else process.env[name] = kept;
  }
}

function inHome<T>(work: (home: string) => T): T {
  const home = mkdtempSync(join(tmpdir(), "ops-env-"));
  try {
    return work(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const run = (home: string, args: string[], env: Record<string, string | undefined>) =>
  guardDefer(["operator-turn", ...args], () =>
    runOpsCommand("operator-turn", args, { cwd: home, env: { HOME: home, ...env } }),
  );
const isDefer = (got: OpsCommandResult): boolean => got.status === "defer";

for (const [mine, theirs] of [
  [undefined, ""],
  ["", undefined],
] as const) {
  await test(`TZ ${JSON.stringify(mine)} here and ${JSON.stringify(theirs)} for Python defers`, () => {
    inHome((home) => {
      const got = withProcessEnv("TZ", theirs, () =>
        run(home, ACQ, { PATH: realPath, ...(mine === undefined ? {} : { TZ: mine }) }),
      );
      assert.ok(isDefer(got), JSON.stringify(got));
      assert.deepEqual(readdirSync(home), []);
    });
  });
}

for (const zone of [undefined, "", "Asia/Tokyo"]) {
  await test(`the same TZ ${JSON.stringify(zone)} on both sides is decided here`, () => {
    inHome((home) => {
      const env = { PATH: realPath, ...(zone === undefined ? {} : { TZ: zone }) };
      const got = withProcessEnv("TZ", zone, () => run(home, ACQ, env));
      assert.ok(got.status === "handled" && got.exitCode === 0, JSON.stringify(got));
    });
  });
}

const verbs: [string, string[]][] = [
  ["renew", ["renew", ...R, "--token", TOKEN]],
  ["release", ["release", ...R, "--token", TOKEN]],
  ["break", ["break", ...R, "--reason", "r"]],
];
await test("a time zone mismatch defers acquire before it creates anything", () => {
  inHome((home) => {
    const got = withProcessEnv("TZ", undefined, () =>
      run(home, ACQ, { PATH: realPath, TZ: "Asia/Tokyo" }),
    );
    assert.ok(isDefer(got), JSON.stringify(got));
    assert.deepEqual(readdirSync(home), [], "the home was touched");
  });
});
for (const [verb, args] of verbs) {
  await test(`a time zone mismatch defers ${verb} without creating the lock file`, () => {
    inHome((home) => {
      const state = join(home, "state");
      mkdirSync(state, 0o700);
      writeFileSync(join(state, `${STEM}.json`), LEASE, { mode: 0o600 });
      const got = withProcessEnv("TZ", undefined, () =>
        run(home, [...args, "--state-dir", state], { PATH: realPath, TZ: "Asia/Tokyo" }),
      );
      assert.ok(isDefer(got), JSON.stringify(got));
      assert.deepEqual(readdirSync(state), [`${STEM}.json`], "a lock file was left behind");
    });
  });
}

// The lock is SQLite in this process, so PATH decides nothing and no python3 runs.
const stubs = (dir: string, marker: string): void => {
  for (const place of ["relbin", "."]) {
    mkdirSync(join(dir, place), { recursive: true });
    const stub = join(dir, place, "python3");
    writeFileSync(stub, `#!/bin/sh\n: > ${marker}\nexit 0\n`);
    chmodSync(stub, 0o755);
  }
};
const lookups: [string, string | undefined][] = [
  ["a relative entry", "relbin"],
  ["the current directory", "."],
  ["an empty entry before a missing one", ":/nonexistent"],
  ["a missing directory", "/nonexistent"],
  ["a relative entry after an absolute one", "/nonexistent:relbin"],
  ["no PATH at all", undefined],
];
for (const [label, path] of lookups) {
  await test(`the turn is taken without python3 through ${label}`, () => {
    inHome((home) => {
      const marker = join(home, "ran");
      const cwd = join(home, "cwd");
      mkdirSync(cwd);
      stubs(cwd, marker);
      const before = process.cwd();
      process.chdir(cwd);
      try {
        const got = run(home, ACQ, path === undefined ? {} : { PATH: path });
        assert.ok(got.status === "handled" && got.exitCode === 0, JSON.stringify(got));
      } finally {
        process.chdir(before);
      }
      assert.ok(!existsSync(marker), "a python3 from the working directory ran");
    });
  });
}
