// Differential tests for Row A5 followups-1b gates.json handling (#618).
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { gatesLockPath } from "../landing/forge/state-files.ts";
import { runFollowups } from "./entry.ts";

const REPO_ROOT = new URL("../../../../", import.meta.url).pathname;
const ORCH_PY = join(REPO_ROOT, "skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T10:20:30+00:00";
const GATE_WARN =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";

const fu = (a: string, l: string, ...rest: string[]) => [
  "followups",
  ...rest,
  "--assets",
  a,
  "--ledger",
  l,
  "--now",
  NOW,
];

const BASE = [
  "version: 1",
  "updated: 2026-12-01T00:00:00+00:00",
  "providers:",
  "  - id: codex",
  "    status: ok",
  "followups:",
  "  - kind: ui-review",
  "    ref: task-active",
  "    needs: ui-ux-review",
  "    recorded_at: 2026-12-24T00:00:00+00:00",
  "  - kind: resume",
  "    ref: task-old",
  "    needs: any",
  "    on_recovery: true",
  "    recorded_at: 2026-12-01T00:00:00+00:00",
  "",
].join("\n");

const fuDigest = (f: Record<string, unknown>) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        after: f.after ?? null,
        fail_on_low: f.fail_on_low ?? null,
        kind: f.kind ?? null,
        needs: f.needs ?? null,
        on_recovery: f.on_recovery ?? null,
        ref: f.ref ?? null,
      }),
    )
    .digest("hex");

const gateFile = (followups: string[], gate = "review-round", ref = "repo/#12") =>
  `${JSON.stringify({ [`${gate}:${ref}`]: { gate, ref, reason: "review-followup-ready", inputs: "abc", grants: {}, retry_after: null, followups } })}\n`;
const dActive = fuDigest({ kind: "ui-review", ref: "task-active", needs: "ui-ux-review" });
const dOther = fuDigest({ kind: "resume", ref: "task-old", needs: "any", on_recovery: true });

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "a5-fu1b-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const readOpt = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);

function normLedger(text: string | undefined): unknown[] | undefined {
  if (text === undefined) return undefined;
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      delete row.idempotency_key;
      delete row.host_id;
      return row;
    });
}

function runPy(home: string, args: string[], extraEnv?: NodeJS.ProcessEnv) {
  const p = spawnSync("python3", [ORCH_PY, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      AGENT_ORCHESTRATION_ENGINE: "python",
      NO_COLOR: "1",
      ...extraEnv,
    },
  });
  return { status: p.status ?? -1, stdout: p.stdout, stderr: p.stderr };
}

function diff(
  t: TestContext,
  seed: string,
  mkArgs: (a: string, l: string) => string[],
  opts?: {
    setup?: (dir: string, ledger: string) => void;
    env?: NodeJS.ProcessEnv;
  },
) {
  const pyHome = sandbox(t);
  const enHome = sandbox(t);
  const [pyA, enA] = [join(pyHome, "assets.yaml"), join(enHome, "assets.yaml")];
  const [pyL, enL] = [join(pyHome, "ledger.jsonl"), join(enHome, "ledger.jsonl")];
  writeFileSync(pyA, seed, { mode: 0o600 });
  writeFileSync(enA, seed, { mode: 0o600 });
  opts?.setup?.(pyHome, pyL);
  opts?.setup?.(enHome, enL);
  const py = runPy(pyHome, mkArgs(pyA, pyL), opts?.env);
  const en = runFollowups(mkArgs(enA, enL), { home: enHome, env: { HOME: enHome, ...opts?.env } });
  assert.equal(en.status, "handled", `expected handled, got ${JSON.stringify(en)}`);
  assert.equal(en.exitCode, py.status, `exit mismatch\npy: ${py.stdout}\nen: ${en.stdout}`);
  assert.equal(en.stderr, py.stderr, "stderr mismatch");
  assert.equal(
    en.stdout.replaceAll(enHome, "<HOME>"),
    py.stdout.replaceAll(pyHome, "<HOME>"),
    "stdout mismatch",
  );
  assert.equal(readOpt(enA), readOpt(pyA), "assets.yaml mismatch");
  assert.equal(readOpt(`${enL}.gates.json`), readOpt(`${pyL}.gates.json`), "gates.json mismatch");
  assert.deepEqual(normLedger(readOpt(enL)), normLedger(readOpt(pyL)), "ledger.jsonl mismatch");
  const segments = (dir: string) =>
    readdirSync(dir)
      .filter((n) => n.startsWith("ledger.jsonl.archive-") || n.startsWith("ledger.jsonl.rollup-"))
      .sort()
      .map((n) => [n, readOpt(join(dir, n))]);
  assert.deepEqual(segments(enHome), segments(pyHome), "ledger segments mismatch");
  return enL;
}

function assertDefersCleanly(
  t: TestContext,
  label: string,
  seed: string,
  mkArgs: (a: string, l: string) => string[],
  setup?: (dir: string, ledger: string) => void,
  env?: NodeJS.ProcessEnv,
) {
  const dir = sandbox(t);
  const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
  writeFileSync(assets, seed, { mode: 0o600 });
  setup?.(dir, ledger);
  const res = runFollowups(mkArgs(assets, ledger), { home: dir, env: { HOME: dir, ...env } });
  assert.equal(res.status, "defer", `${label}: ${JSON.stringify(res)}`);
  assert.equal(readOpt(assets), seed, `${label}: assets mutated`);
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.endsWith(".lock.sqlite")),
    [],
    `${label}: lockfile created`,
  );
}

await test("done with gates.json clears gate and appends resolved-followups-done", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 }),
  });
});

await test("done with gates.json decrements remaining followups without appending ledger", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive, dOther]), { mode: 0o600 }),
  });
});

await test("done with unrelated or corrupt gates.json matches Python", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dOther]), { mode: 0o600 }),
  });
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, "not-json\n", { mode: 0o600 }),
  });
});

await test("done with symlinked ledger and gates.json matches Python", (t) => {
  const [pyHome, enHome] = [sandbox(t), sandbox(t)];
  for (const h of [pyHome, enHome]) {
    writeFileSync(join(h, "assets.yaml"), BASE, { mode: 0o600 });
    const real = join(h, "real.jsonl");
    writeFileSync(real, "", { mode: 0o600 });
    writeFileSync(`${real}.gates.json`, gateFile([dActive]), { mode: 0o600 });
    symlinkSync(real, join(h, "link.jsonl"));
  }
  const py = runPy(
    pyHome,
    fu(join(pyHome, "assets.yaml"), join(pyHome, "link.jsonl"), "--done", "task-active"),
  );
  const en = runFollowups(
    fu(join(enHome, "assets.yaml"), join(enHome, "link.jsonl"), "--done", "task-active"),
    { home: enHome, env: { HOME: enHome } },
  );
  assert.equal(en.status, "handled", JSON.stringify(en));
  assert.equal(en.exitCode, py.status);
  assert.equal(en.stdout.replaceAll(enHome, "<HOME>"), py.stdout.replaceAll(pyHome, "<HOME>"));
  assert.equal(
    readOpt(join(enHome, "real.jsonl.gates.json")),
    readOpt(join(pyHome, "real.jsonl.gates.json")),
  );
  assert.deepEqual(
    normLedger(readOpt(join(enHome, "real.jsonl"))),
    normLedger(readOpt(join(pyHome, "real.jsonl"))),
  );
});

await test("rekey with gates.json clears gate and appends resolved-association", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "org/repo#42"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 }),
  });
});

await test("rekey with gates.json decrements remaining followups and reports corrupt index", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "org/repo#42"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, gateFile([dActive, dOther]), { mode: 0o600 }),
  });
  diff(t, BASE, (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "org/repo#42"), {
    setup: (_, l) => writeFileSync(`${l}.gates.json`, "not-json\n", { mode: 0o600 }),
  });
});

await test("done and rekey defer cleanly pre-lock on numeric gate digest field", (t) => {
  const numeric = BASE.replace("needs: ui-ux-review", "needs: 42");
  const setup = (_: string, l: string) =>
    writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 });
  assertDefersCleanly(
    t,
    "done-numeric",
    numeric,
    (a, l) => fu(a, l, "--done", "task-active"),
    setup,
  );
  assertDefersCleanly(
    t,
    "rekey-numeric",
    numeric,
    (a, l) => fu(a, l, "--rekey", "task-active", "--ref", "org/repo#42"),
    setup,
  );
});

await test("done with gates.json defers pre-lock on invalid AO_LEDGER_INDEX", (t) => {
  const setup = (_: string, l: string) =>
    writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 });
  assertDefersCleanly(
    t,
    "bad-index-env",
    BASE,
    (a, l) => fu(a, l, "--done", "task-active"),
    setup,
    {
      AO_LEDGER_INDEX: "maybe",
    },
  );
});

await test("gate rotation uses shared storage preferences and preserves rolled-up segments", (t) => {
  const assets = `${BASE}preferences:
  ledger:
    rotate_bytes: 1
harnesses:
  t3:
    preferences:
      ledger:
        rotate_bytes: 0
`;
  const old = '{"event":"gate"}\n';
  const through = "0000000000000010";
  const next = "0000000000000011";
  const ledger = diff(t, assets, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => {
      writeFileSync(`${l}.gates.json`, gateFile([dActive]), { mode: 0o600 });
      writeFileSync(l, old, { mode: 0o600 });
      writeFileSync(`${l}.rollup-${through}`, old, { mode: 0o600 });
      writeFileSync(`${l}.rollup`, JSON.stringify({ version: 1, through, sources: {} }));
    },
    env: { T3CODE_THREAD_ID: "thread-1" },
  });
  assert.equal(readOpt(`${ledger}.archive-${next}`), old);
  assert.equal(readOpt(`${ledger}.rollup-${through}`), old);
});

await test("done with unusable gate lock warns like Python while committing assets.yaml", (t) => {
  diff(t, BASE, (a, l) => fu(a, l, "--done", "task-active"), {
    setup: (_, l) => {
      const gates = `${l}.gates.json`;
      writeFileSync(gates, gateFile([dActive]), { mode: 0o600 });
      writeFileSync(gatesLockPath(gates), "", { mode: 0o644 });
    },
  });
});

await test("done waits for SQLite gates.json.lock.sqlite before updating gates.json", async (t) => {
  const dir = sandbox(t);
  const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
  const gates = `${ledger}.gates.json`;
  const lockPath = gatesLockPath(gates);
  writeFileSync(assets, BASE, { mode: 0o600 });
  writeFileSync(gates, gateFile([dActive, dOther]), { mode: 0o600 });
  const lockMod = new URL("../shared/lock-db.ts", import.meta.url).href;
  const entryMod = new URL("./entry.ts", import.meta.url).href;
  const waitLine = (child: ChildProcess, marker: string) =>
    new Promise<void>((resolve, reject) => {
      let buf = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes(marker)) resolve();
      });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`holder exited early: ${String(code)}`)));
    });
  const holder = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readSync, writeFileSync } from "node:fs";
import { tryLockDb } from ${JSON.stringify(lockMod)};
const handle = tryLockDb(process.argv[1]);
if (!handle) process.exit(2);
try {
  process.stdout.write("HELD\\n");
  const b = Buffer.alloc(1);
  while (readSync(0, b, 0, 1, null) > 0) {}
  writeFileSync(process.argv[2], ${JSON.stringify(gateFile([dActive]))}, { mode: 0o600 });
} finally {
  handle.release();
}`,
      lockPath,
      gates,
    ],
    { env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, stdio: ["pipe", "pipe", "pipe"] },
  );
  t.after(() => {
    holder.stdin.end();
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
  });
  await waitLine(holder, "HELD\n");
  const contender = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { runFollowups } from ${JSON.stringify(entryMod)};
const res = runFollowups(${JSON.stringify(fu(assets, ledger, "--done", "task-active"))}, { home: process.argv[1], env: { HOME: process.argv[1] } });
process.stdout.write(JSON.stringify(res));`,
      dir,
    ],
    { env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let out = "";
  contender.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  holder.stdin.end();
  const code = await new Promise<number | null>((resolve) => contender.once("exit", resolve));
  assert.equal(code, 0);
  const parsed = JSON.parse(out) as { status: string; exitCode?: number; stdout?: string };
  assert.equal(parsed.status, "handled", out);
  assert.equal(parsed.exitCode, 0, out);
  assert.equal(parsed.stdout?.includes(GATE_WARN), false, out);
  assert.equal(existsSync(gates), false, "gates.json should be cleared after holder updates it");
  const rows = normLedger(readOpt(ledger));
  assert.ok(rows !== undefined && rows.length === 1);
  assert.equal((rows[0] as Record<string, unknown>).reason, "resolved-followups-done");
});

await test("F1: done defers pre-lock without unlinking gates.json containing >2^53 int", (t) => {
  const bigGate = `${JSON.stringify({ "review-round:repo/#12": { gate: "review-round", ref: "repo/#12", reason: "review-followup-ready", inputs: "abc", grants: {}, retry_after: null, followups: [dActive] } }).slice(0, -1)},"extra":9007199254740993}\n`;
  const dir = sandbox(t);
  const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
  const gates = `${ledger}.gates.json`;
  writeFileSync(assets, BASE, { mode: 0o600 });
  writeFileSync(gates, bigGate, { mode: 0o600 });
  const res = runFollowups(fu(assets, ledger, "--done", "task-active"), {
    home: dir,
    env: { HOME: dir },
  });
  assert.equal(res.status, "defer", JSON.stringify(res));
  assert.equal(readOpt(assets), BASE, "assets.yaml mutated on defer");
  assert.equal(readOpt(gates), bigGate, "gates.json must remain intact on defer");
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.endsWith(".lock.sqlite")),
    [],
    "lockfile created on defer",
  );
});

await test("F2: done warns instead of deferring when gate lock creation hits ENOSPC post-commit", (t) => {
  const dir = sandbox(t);
  const [assets, ledger] = [join(dir, "assets.yaml"), join(dir, "ledger.jsonl")];
  const gates = `${ledger}.gates.json`;
  const lockPath = gatesLockPath(gates);
  writeFileSync(assets, BASE, { mode: 0o600 });
  writeFileSync(gates, gateFile([dActive]), { mode: 0o600 });
  const entryMod = new URL("./entry.ts", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const origOpen = fs.openSync;
const target = process.argv[1];
fs.openSync = function (p, ...rest) {
  if (p === target) {
    const err = new Error("ENOSPC: no space left on device");
    err.code = "ENOSPC";
    err.errno = -28;
    throw err;
  }
  return origOpen.call(this, p, ...rest);
};
syncBuiltinESMExports();
const { runFollowups } = await import(${JSON.stringify(entryMod)});
const res = runFollowups(${JSON.stringify(fu(assets, ledger, "--done", "task-active"))}, { home: process.argv[2], env: { HOME: process.argv[2] } });
process.stdout.write(JSON.stringify(res));`,
      lockPath,
      dir,
    ],
    { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir } },
  );
  assert.equal(child.status, 0, child.stderr);
  const res = JSON.parse(child.stdout) as { status: string; exitCode?: number; stdout?: string };
  assert.equal(res.status, "handled", child.stdout);
  assert.equal(res.exitCode, 0, child.stdout);
  assert.ok((res.stdout ?? "").includes(GATE_WARN), child.stdout);
  assert.ok(!readFileSync(assets, "utf8").includes("ref: task-active"), "assets should commit");
  assert.equal(readOpt(gates), gateFile([dActive]), "gates.json should stay intact");
});

await test("F3: done with unreadable gates.json (mode 000) matches Python (exit 0 + GATE_WARN)", (t) => {
  const [pyHome, enHome] = [sandbox(t), sandbox(t)];
  const [pyA, enA] = [join(pyHome, "assets.yaml"), join(enHome, "assets.yaml")];
  const [pyL, enL] = [join(pyHome, "ledger.jsonl"), join(enHome, "ledger.jsonl")];
  const [pyG, enG] = [`${pyL}.gates.json`, `${enL}.gates.json`];
  for (const [a, g] of [
    [pyA, pyG],
    [enA, enG],
  ] as const) {
    writeFileSync(a, BASE, { mode: 0o600 });
    writeFileSync(g, gateFile([dActive]), { mode: 0o600 });
    chmodSync(g, 0o000);
  }
  try {
    const py = runPy(pyHome, fu(pyA, pyL, "--done", "task-active"));
    const en = runFollowups(fu(enA, enL, "--done", "task-active"), {
      home: enHome,
      env: { HOME: enHome },
    });
    assert.equal(en.status, "handled", JSON.stringify(en));
    assert.equal(en.exitCode, py.status, `py: ${py.stdout}\nen: ${en.stdout}`);
    assert.equal(py.status, 0, py.stdout);
    assert.equal(en.stdout, py.stdout, "stdout mismatch");
    assert.ok(en.stdout.includes(GATE_WARN), en.stdout);
    assert.equal(readOpt(enA), readOpt(pyA), "assets.yaml mismatch");
    assert.ok(!readFileSync(enA, "utf8").includes("ref: task-active"));
  } finally {
    chmodSync(pyG, 0o600);
    chmodSync(enG, 0o600);
  }
  assert.equal(readOpt(enG), gateFile([dActive]), "gates.json must remain intact");
  assert.equal(readOpt(enG), readOpt(pyG), "gates.json mismatch");
});
