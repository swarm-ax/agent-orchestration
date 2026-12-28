// Round 2 regression tests for P6b-1 v2: tight-budget read-only replays skip creating `again`,
// intermediate read-only calls keep `again.tmp` intact, size+mtime-preserving in-place archive
// writes are caught via ctimeNs+nlink, and unilateral engine replacements prune `sharedArchives`.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";

import { bwrapWorks } from "./box.ts";
import { replay } from "./replay.ts";

const ASSETS = "version: 1\nupdated: 2026-11-20T09:00:00+00:00\npreferences: {}\nproviders: []\n";

void test("tight-budget read-only query succeeds without creating again", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-tight-ro-"));
  const saved = process.env["AO_SCRATCH_MAX_BYTES"];
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    writeFileSync(join(real.config, "data.txt"), "x".repeat(1000));
    const work = join(home, "work");
    const scratch = join(top, "scratch");
    mkdirSync(work);
    mkdirSync(scratch);
    const orch = join(top, "ro.py");
    const engine = join(top, "ro.mjs");
    writeFileSync(
      orch,
      `import sys
if sys.argv[1:] == ["ping", "--now"]:
    sys.exit("error: unrecognized arguments: --now")
print("pong")
`,
    );
    writeFileSync(
      engine,
      'process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:"pong\\n",stderr:""}));',
    );
    // 2 copies of ~1078 B fit under 2500 B; a 3rd copy would exceed it.
    process.env["AO_SCRATCH_MAX_BYTES"] = "2500";
    let sawAgain = false;
    const rows = replay([{ argv: ["ping"], cwd: work }], {
      real,
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: "2026-12-24T12:00:00+00:00",
      scratch,
      orch,
      engine: [process.execPath, engine],
      progress: () => {
        const [entry] = readdirSync(scratch);
        sawAgain = entry !== undefined && existsSync(join(scratch, entry, "again"));
      },
    });
    assert.equal(rows[0]?.verdict, "answered equal");
    assert.equal(sawAgain, false);
  } finally {
    if (saved === undefined) Reflect.deleteProperty(process.env, "AO_SCRATCH_MAX_BYTES");
    else process.env["AO_SCRATCH_MAX_BYTES"] = saved;
    rmSync(top, { recursive: true, force: true });
  }
});

void test("three-call sequence with intermediate read-only equal call keeps again intact", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-keep-again-"));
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
    const orch = join(top, "seq.py");
    const engine = join(top, "seq.mjs");
    writeFileSync(
      orch,
      `import os, sys, time
cmd = sys.argv[1]
if sys.argv[2:] == ["--now"]:
    sys.exit("error: unrecognized arguments: --now")
if cmd == "ping":
    print("pong")
else:
    digits = 6 if os.environ["TMPDIR"].endswith("again.tmp") else 5
    print("%.*f" % (digits, time.time()))
`,
    );
    writeFileSync(
      engine,
      `const [cmd] = JSON.parse(process.argv[2]);
const out = cmd === "ping" ? "pong\\n" : (Date.now()/1000).toFixed(6)+"\\n";
process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:out,stderr:""}));
`,
    );
    const rows = replay(
      [
        { argv: ["rand"], cwd: work },
        { argv: ["ping"], cwd: work },
        { argv: ["rand"], cwd: work },
      ],
      {
        real,
        env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
        now: "2026-12-24T12:00:00+00:00",
        scratch,
        orch,
        engine: [process.execPath, engine],
      },
    );
    assert.deepEqual(
      rows.map((r) => r.verdict),
      ["not reproducible", "answered equal", "not reproducible"],
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("size- and mtime-preserving in-place archive write is caught as diverged", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-mtime-mut-"));
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    writeFileSync(join(real.config, "ledger.jsonl.archive-2026122800000001"), '{"a":1}\n');
    const work = join(home, "work");
    const scratch = join(top, "scratch");
    mkdirSync(work);
    mkdirSync(scratch);
    const orch = join(top, "stealth.py");
    const engine = join(top, "noop.mjs");
    writeFileSync(
      orch,
      `import os, sys
if sys.argv[1:] == ["stealth", "--now"]:
    sys.exit("error: unrecognized arguments: --now")
p = os.path.expanduser("~/.config/agent-orchestration/ledger.jsonl.archive-2026122800000001")
st = os.stat(p)
with open(p, "r+b") as f:
    f.write(b'{"a":2}\\n')
os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns))
print("ok")
`,
    );
    writeFileSync(
      engine,
      'process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:"ok\\n",stderr:""}));',
    );
    const rows = replay([{ argv: ["stealth"], cwd: work }], {
      real,
      env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
      now: "2026-12-24T12:00:00+00:00",
      scratch,
      orch,
      engine: [process.execPath, engine],
    });
    assert.equal(rows[0]?.verdict, "diverged");
    assert.equal(
      rows[0].differences.some(
        (d) => d.where === "tree" && d.path === "config/ledger.jsonl.archive-2026122800000001",
      ),
      true,
    );
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});

void test("chain mode prunes sharedArchives after unilateral engine replacement", () => {
  if (!bwrapWorks()) return;
  const top = mkdtempSync(join(tmpdir(), "ao-twin-chain-prune-"));
  try {
    const home = join(top, "home");
    const real = {
      config: join(home, ".config", "agent-orchestration"),
      state: join(home, ".local", "state", "agent-orchestration"),
    };
    mkdirSync(real.config, { recursive: true });
    mkdirSync(real.state, { recursive: true });
    writeFileSync(join(real.config, "assets.yaml"), ASSETS);
    writeFileSync(join(real.config, "ledger.jsonl.archive-2026122800000001"), '{"a":1}\n');
    const work = join(home, "work");
    const scratch = join(top, "scratch");
    mkdirSync(work);
    mkdirSync(scratch);
    const orch = join(top, "chain.py");
    const engine = join(top, "chain.mjs");
    writeFileSync(
      orch,
      `import os, sys
cmd = sys.argv[1]
if sys.argv[2:] == ["--now"]:
    sys.exit("error: unrecognized arguments: --now")
p = os.path.expanduser("~/.config/agent-orchestration/ledger.jsonl.archive-2026122800000001")
if cmd == "append":
    with open(p, "a") as f:
        f.write('{"a":2}\\n')
print("ok")
`,
    );
    writeFileSync(
      engine,
      `import { appendFileSync, chmodSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const [cmd] = JSON.parse(process.argv[2]);
const p = join(homedir(), ".config/agent-orchestration/ledger.jsonl.archive-2026122800000001");
if (cmd === "replace") {
  const st = statSync(p);
  const tmp = p + ".tmp";
  writeFileSync(tmp, readFileSync(p));
  chmodSync(tmp, st.mode & 0o777);
  renameSync(tmp, p);
} else {
  appendFileSync(p, '{"a":2}\\n');
}
process.stdout.write(JSON.stringify({deferred:false,exit:0,stdout:"ok\\n",stderr:""}));
`,
    );
    const rows = replay(
      [
        { argv: ["replace"], cwd: work },
        { argv: ["append"], cwd: work },
      ],
      {
        real,
        env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8" },
        now: "2026-12-24T12:00:00+00:00",
        scratch,
        orch,
        engine: [process.execPath, engine],
        chain: true,
      },
    );
    assert.equal(rows[1]?.verdict, "equal on Python's turn");
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
