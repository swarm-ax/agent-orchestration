import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  copies,
  envFor,
  grouped,
  noIO,
  NOW,
  python,
  sample,
  snapshot,
} from "../../host/probe-argv.fixture.ts";
import { prepareBridgeArgv } from "../../slice-router/bridge-discovery.ts";
import { runNodePorted } from "../../slice-router/wire-node.ts";
import { runProbeCommand } from "./probe.ts";

// Answered: syntax, help, and admitted live/capability argv, including both threshold overrides.
// Deferred natively: keyed invocations, unadmitted capability flags, unusual clocks.
// The Python bridge still supplies the harness discovery scope.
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
  ["--full", "-="],
  ["--full", "-=x", "--help"],
  ["extra", "-=", "--catalog="],
  ["--help", "-=x"],
  ["--", "-=x"],
];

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
    ["--provider=codex", "--now", "2026-W52-5"],
  ]) {
    const env = envFor(ts);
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
  }
  assert.deepEqual(snapshot(ts), before);
});

for (const { flags, exit } of [
  { flags: ["--idempotency-key", "keep"], exit: 3 },
  { flags: ["--capabilities", "--provider", "claude"], exit: 0 },
  { flags: ["--capabilities", "--low-threshold", "80", "--fresh"], exit: 3 },
]) {
  void test(`Python fallback preserves discovery scope and argv for ${flags.join(" ")}`, (t) => {
    const { ts, py } = copies(t, ["claude", "codex"]);
    const assets = join(ts, "assets.yaml");
    const discoveryExport = join(ts, "export.json");
    const env = {
      ...envFor(ts),
      XDG_STATE_HOME: join(ts, "state"),
      AGENT_ORCHESTRATION_ASSETS: assets,
    };
    writeFileSync(
      discoveryExport,
      JSON.stringify({
        providers: [{ providerInstanceId: "codex", canRunChildTask: true, models: ["m1"] }],
      }),
    );
    const argv = [
      "probe",
      "--assets",
      "assets.yaml",
      "--ledger",
      "ledger.jsonl",
      "--now",
      NOW,
      ...flags,
    ];
    const cold = prepareBridgeArgv(argv, {
      env: { ...env, AO_HARNESS_DISCOVERY_FILE: discoveryExport },
      cwd: ts,
    });
    assert.equal(cold.status, "run");
    assert.deepEqual(cold.argv.slice(0, argv.length), argv);
    const [flag, value] = cold.argv.slice(argv.length);
    assert.equal(flag, "--available");
    assert.equal(value?.startsWith("@"), true);
    const warm = prepareBridgeArgv(argv, { env, cwd: ts });
    assert.deepEqual(warm, cold);

    // Run the injected command with fake providers. Any call to Claude throws.
    const expected = python(py, cold.argv.slice(1));
    assert.equal(expected.exitCode, exit, `${expected.stdout}\n${expected.stderr}`);
    if (exit === 3) assert.equal(readFileSync(join(py, "sampled"), "utf8"), "codex\n");
    else assert.ok(!readdirSync(py).includes("sampled"));

    const explicit = [...argv, "--available=codex:m1"];
    assert.deepEqual(prepareBridgeArgv(explicit, { env, cwd: ts }), {
      status: "run",
      argv: explicit,
    });
  });
}

void test("argparse colour fallback skips all discovery reads on help and usage errors", async (t) => {
  const { ts } = copies(t);
  const env = { ...envFor(ts), FORCE_COLOR: "1" };
  const read = t.mock.fn(noIO);
  for (const argv of [
    ["probe", "--hel"],
    ["probe", "--available", "--help"],
  ]) {
    assert.equal(await runNodePorted(argv, { env, cwd: ts, read }), undefined);
    assert.deepEqual(prepareBridgeArgv(argv, { env, cwd: ts, read }), { status: "run", argv });
  }
  assert.equal(read.mock.callCount(), 0);
});

void test("the final invalid clock defers before reading assets or calling a sampler", (t) => {
  const { ts } = copies(t);
  const before = snapshot(ts);
  const effect = t.mock.fn(noIO);
  assert.deepEqual(
    runProbeCommand(["--provider=codex", "--now", NOW, "--n=2026-02-30"], {
      cwd: ts,
      env: envFor(ts),
      ops: { readFile: effect },
      samplers: { codex: effect },
    }),
    { status: "defer", reason: "invalid or unsupported probe date" },
  );
  assert.equal(effect.mock.callCount(), 0);
  assert.deepEqual(snapshot(ts), before);
});

void test("a global harness does not admit a keyed probe", async (t) => {
  const { ts } = copies(t);
  const effect = t.mock.fn(noIO);
  const argv = ["--harness=demo", "probe", "--provider=codex", "--idempotency-key=fixture"];
  for (const allowPython of [true, false]) {
    let stderr = "";
    assert.equal(
      await runNodePorted(argv, {
        cwd: ts,
        env: envFor(ts),
        read: effect,
        load: effect,
        stdout: effect,
        stderr: (text) => {
          stderr += text;
        },
        allowPython,
      }),
      allowPython ? undefined : 1,
    );
    assert.equal(
      stderr,
      allowPython
        ? ""
        : "error: probe --idempotency-key needs Python\naction: this orch probe call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers\n",
    );
  }
  assert.equal(effect.mock.callCount(), 0);
});
