import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonRegex } from "../../parity/regex.ts";
import { prepareBridgeArgv } from "../../slice-router/bridge-discovery.ts";
import { runNodePorted } from "../../slice-router/wire-node.ts";
import { runProbeCommand } from "./probe.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const NOW = "2026-12-25T12:00:00+00:00";

// Answered: syntax, help, and admitted live/capability argv, including both threshold overrides.
// Deferred with original argv: keyed invocations, mixed capabilities, discovery files, unusual clocks.
// Never on help/error: read assets or evidence, touch caches or locks, or call a sampler.
const syntax = [
  ["--hel"],
  ["--unknown", "extra", "-hey", "--ledger"],
  ["--help", "--a"],
  ["--a=abc", "--help"],
  ["--full=1", "--help"],
  ["--help=1"],
  ["-hh=1"],
  ["-h-"],
  ["--help", "--idempotency-key=unused"],
  ["--cat", "--help"],
  ["--led", "-some-file"],
  ["--assets=", "--help"],
  ["--ledger", " \u0085"],
  ["--catalog", "", "--catalog=valid"],
  ["--low", "broken", "--low", "80", "--help"],
  ["--ex", "-1e-x"],
  ["--low=0x10"],
  ["--low", "-inf"],
  ["--cap", "--ledgre", "--fulll", "extra"],
  ["--", "--help", "--fulll"],
  ["--cap=", "--idempotent"],
];

const sample = { used_percent: 90, window: "5h", resets_at: "2026-12-25T17:00:00+00:00" };
const grouped = { groups: [{ name: "fixture", models: ["model"], ...sample }] };
const oracle = String.raw`
import json, shutil, socket, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import orch
def forbidden(*args, **kwargs):
    raise AssertionError("unexpected provider or network")
sample = json.loads(sys.argv[3])
def codex(*args, **kwargs):
    if sample is None:
        return None, f"unverified (no sessions dir at {Path.home()}/.codex/sessions)"
    Path("sampled").write_text("codex\n")
    return sample, None
socket.create_connection = socket.socket.connect = forbidden
shutil.which = lambda *args, **kwargs: None
orch.probe_codex = codex
orch.probe_claude = orch.probe_antigravity = forbidden
sys.argv[0] = sys.argv[2]
raise SystemExit(orch.main(["probe", *sys.argv[4:]]))
`;

function copies(t: TestContext, provider = "codex") {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-probe-argv-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "base");
  const ts = join(root, "ts");
  const py = join(root, "py");
  mkdirSync(base);
  writeFileSync(
    join(base, "assets.yaml"),
    `version: 1\nproviders:\n  - id: ${provider}\n    status: ok\n`,
  );
  for (const dir of [ts, py]) {
    cpSync(base, dir, { recursive: true });
  }
  return { ts, py };
}

const envFor = (cwd: string) => ({
  HOME: cwd,
  TMPDIR: cwd,
  PATH: "/usr/bin:/bin",
  TZ: "UTC",
  LC_ALL: "C",
  AO_ENGINE: "ts",
  T3CODE_THREAD_ID: "fixture",
  AO_LEDGER_CACHE: "0",
  AO_REQUIRE_ENGINE_SANDBOX: "1",
});

function python(
  cwd: string,
  args: readonly string[],
  reading: typeof sample | typeof grouped | null = sample,
) {
  const child = spawnSync(
    "python3",
    ["-I", "-B", "-c", oracle, dirname(ORCH), ORCH, JSON.stringify(reading), ...args],
    { cwd, env: envFor(cwd), encoding: "utf8", timeout: 10_000 },
  );
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return { status: "handled", exitCode: child.status, stdout: child.stdout, stderr: child.stderr };
}

function fileBytes(path: string, name: string): Buffer | string {
  const bytes = readFileSync(path);
  if (name.endsWith(".lock.sqlite")) {
    assert.equal(bytes.subarray(0, 16).toString(), "SQLite format 3\0");
    // SQLite header bytes 96–99 are the writer library's version.
    bytes.fill(0, 96, 100);
  }
  if (name.endsWith(".jsonl")) {
    // Every new sample gets a random idempotency key in each engine.
    return bytes
      .toString()
      .replaceAll(
        pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g"),
        '"idempotency_key":"<uuid>"',
      );
  }
  return bytes;
}

function snapshot(cwd: string): unknown {
  return readdirSync(cwd, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [
      entry.name,
      entry.isDirectory()
        ? snapshot(join(cwd, entry.name))
        : fileBytes(join(cwd, entry.name), entry.name),
    ]);
}

function noIO(): never {
  return assert.fail("probe argv decision attempted I/O");
}

for (const args of syntax) {
  void test(`probe syntax matches Python for ${JSON.stringify(args)}`, async (t) => {
    const { py, ts } = copies(t);
    const before = snapshot(py);
    const expected = python(py, args);
    assert.ok([0, 1, 2].includes(expected.exitCode ?? -1), expected.stderr);
    const env = envFor(ts);
    const read = t.mock.fn(noIO);
    assert.deepEqual(
      runProbeCommand(args, {
        cwd: ts,
        env,
        ops: { readFile: noIO },
        samplers: { codex: noIO },
        hasAgy: noIO,
      }),
      expected,
    );
    assert.deepEqual(prepareBridgeArgv(["probe", ...args], { cwd: ts, env, read }), {
      status: "run",
      argv: ["probe", ...args],
    });
    for (const allowPython of [true, false]) {
      let stdout = "";
      let stderr = "";
      const exit = await runNodePorted(["probe", ...args], {
        cwd: ts,
        env,
        read,
        allowPython,
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      });
      assert.deepEqual({ status: "handled", exitCode: exit, stdout, stderr }, expected);
    }
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(snapshot(py), before);
    assert.deepEqual(snapshot(ts), before);
  });
}

const live = [
  { flags: ["--low", "80", "--low-th=9_5.0"], exit: 0 },
  { flags: ["--low", "٩٠", "--ex", "95"], exit: 3 },
  { flags: ["--ex=98", "--exhausted-t", "9e1"], exit: 4 },
  { flags: ["--low", "-1e0", "--ex", "inf"], exit: 3 },
  { flags: ["--low=nan", "--ex=nan"], exit: 0 },
  { flags: ["--ex=0"], exit: 4 },
  { flags: ["--low=95"], exit: 0, reading: grouped },
  { flags: ["--ex=90"], exit: 4, reading: grouped },
];

for (const { flags, exit, reading = sample } of live) {
  void test(`thresholds reach live status for ${flags.join(" ")}`, (t) => {
    const { ts, py } = copies(t);
    const args = [
      "--asse=unused.yaml",
      "--assets",
      "assets.yaml",
      "--prov",
      "unused",
      "--provider=codex",
      "--led=unused.jsonl",
      "--ledger",
      "ledger.jsonl",
      "--no",
      NOW,
      "--fr",
      "--fresh",
      ...flags,
    ];
    // Stable host identity for byte-for-byte quota rows.
    for (const dir of [ts, py]) {
      const state = join(dir, ".local", "state", "agent-orchestration");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "host-id"), "feedbeef\n", { mode: 0o600 });
    }
    const expected = python(py, args, reading);
    assert.equal(expected.exitCode, exit, expected.stderr);
    const actual = runProbeCommand(args, {
      cwd: ts,
      env: envFor(ts),
      hasAgy: () => false,
      samplers: {
        codex: () => {
          writeFileSync(join(ts, "sampled"), "codex\n");
          return { ok: true, result: reading };
        },
      },
    });
    assert.deepEqual(actual, expected);
    assert.deepEqual(snapshot(ts), snapshot(py));
  });
}

void test("capability prefixes and repeats select the final assets, ledger, and clock", (t) => {
  const { ts, py } = copies(t);
  const args = [
    "--cap",
    "--capabilities",
    "--ass=absent",
    "--assets=assets.yaml",
    "--led=absent",
    "--ledger=ledger.jsonl",
    "--no=2000-01-01",
    "--now",
    NOW,
    "--fu",
    "--full",
  ];
  const expected = python(py, args, null);
  assert.equal(expected.exitCode, 0, expected.stderr);
  assert.ok(expected.stdout.includes("no sessions dir"));
  assert.deepEqual(runProbeCommand(args, { cwd: ts, env: envFor(ts) }), {
    ...expected,
    stdout: expected.stdout.replaceAll(py, ts),
  });
  assert.deepEqual(snapshot(ts), snapshot(py));
});

void test("unsupported probe argv defers unchanged before effects", (t) => {
  const { ts } = copies(t);
  const before = snapshot(ts);
  for (const args of [
    ["--idempotency-key", "keep"],
    ["--idempotency-key=first", "--id", "last"],
    ["--id=keep", "--prov=codex"],
    ["--cap", "--init"],
    ["--cap", "--low=95"],
    ["--cap", "--cat=custom.yaml"],
    ["--cap", "--prov=codex"],
    ["--cap", "--fr"],
    ["--cap", "--av=codex:model"],
    ["--available", "@offers"],
    ["--provider=codex", "--now", "2026-W52-5"],
  ]) {
    const env = envFor(ts);
    const argv = ["probe", ...args];
    assert.equal(
      runProbeCommand(args, {
        cwd: ts,
        env,
        ops: { readFile: noIO },
        samplers: { codex: noIO },
        hasAgy: noIO,
      }).status,
      "defer",
    );
    if (!args.includes("--available") && !args.includes("--now"))
      assert.deepEqual(prepareBridgeArgv(argv, { cwd: ts, env, read: noIO }), {
        status: "run",
        argv,
      });
  }
  assert.deepEqual(snapshot(ts), before);
});
