// Verifies that twin replay holds `replay.lock.sqlite` (S_replay = 1) while running, releases it
// on exit, and skips creating the lazy `again` copy when no call diverges.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

import { tryLock } from "../../scratch-dir.ts";
import { bwrapWorks } from "./box.ts";
import { replay } from "./replay.ts";

const ORCH = join(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const ASSETS = "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";
const CLASSIFY = [
  "classify",
  "--size",
  "1",
  "--uncertainty",
  "1",
  "--deps",
  "1",
  "--consequences",
  "1",
  "--verification",
  "1",
  "--coordination",
  "1",
];

void test("replay holds replay.lock.sqlite while running and skips creating again on equal calls", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-slot-"));
  const slotDir = join(top, "slots");
  mkdirSync(slotDir, { mode: 0o700 });
  const lockPath = join(slotDir, "replay.lock.sqlite");
  const saved = {
    ci: process.env["CI"],
    dir: process.env["AO_VERIFY_SLOT_DIR"],
    bypass: process.env["AO_VERIFY_SLOT"],
  };
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    const work = join(home, "work");
    const scratch = join(top, "scratch");
    mkdirSync(work);
    mkdirSync(scratch);
    process.env["CI"] = "";
    process.env["AO_VERIFY_SLOT_DIR"] = slotDir;
    Reflect.deleteProperty(process.env, "AO_VERIFY_SLOT");
    let sawLockHeld = false;
    let sawAgainAbsent = false;
    const rows = replay([{ argv: CLASSIFY, cwd: work }], {
      real,
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: "2026-12-24T12:00:00+00:00",
      scratch,
      orch: ORCH,
      progress: () => {
        sawLockHeld = existsSync(lockPath) && tryLock(lockPath, false) === undefined;
        const [entry] = readdirSync(scratch);
        sawAgainAbsent = entry !== undefined && !existsSync(join(scratch, entry, "again"));
      },
    });
    assert.equal(rows[0]?.verdict, "answered equal");
    assert.equal(sawLockHeld, true, "replay.lock.sqlite must be held during replay");
    assert.equal(sawAgainAbsent, true, "again copy must not be created when no call diverges");
    const released = tryLock(lockPath, false);
    assert.notEqual(released, undefined, "replay.lock.sqlite must be released after replay");
    released?.close();
  } finally {
    for (const [key, value] of [
      ["CI", saved.ci],
      ["AO_VERIFY_SLOT_DIR", saved.dir],
      ["AO_VERIFY_SLOT", saved.bypass],
    ] as const) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    rmSync(top, { recursive: true, force: true });
  }
});
