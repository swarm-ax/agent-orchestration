import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { runDiscover } from "../commands/ops/discover.ts";
import { discoveryCachePath } from "../host/discovery.ts";
import { copies, noIO, snapshot } from "../host/probe-argv.fixture.ts";
import { applyDiscoveryBridge, prepareBridgeArgv } from "./bridge-discovery.ts";
import {
  assets,
  common,
  env,
  json,
  live,
  node,
  orch,
  raceHook,
  run,
} from "./probe-harness.fixture.ts";
import { runNodePorted } from "./wire-node.ts";

// Route | Answer | Defer unchanged | Never
// CLI, direct | Global prefix, env fallback, help, aliases | Unknown globals, keyed/mixed mode | State I/O for syntax
// CLI, discovery | Same-harness cached offers, including the bridge's non-t3 scope | Refresh or save needing effects | Foreign offers or repeated capture
// Daemon | mutate params.harness, using the framed caller env | Unported forms and keys | Daemon env
// MCP | orch_query probe harness via mutate | Unsupported argv reaches the original RPC fallback | Move the prefix into probe's local flags
// All answers | Compare exit/status, both streams and final files against Python | No sampler or writes on argument defer | Include injected flags in a retry

for (const [prefix, override, scoped] of [
  [["--harness", "codex"], "t3", true],
  [["--harness=codex"], "t3", true],
  [["--har", "  codex  "], "t3", true],
  [["--ha=t3", "--harness", "codex"], "t3", true],
  [["--harness="], "codex", true],
  [["--harness=t3"], "codex", false],
  [[], "codex", true],
] as const) {
  void test(`CLI probe projects ${JSON.stringify(prefix)} over ${override} like Python`, (t) => {
    const { ts, py } = copies(t);
    for (const cwd of [ts, py]) writeFileSync(join(cwd, "assets.yaml"), assets);
    const argv = [...prefix, "probe", ...live];
    const flags = { AGENT_ORCHESTRATION_HARNESS: override };
    const expected = run("python3", ["-I", "-B", orch, ...argv], py, { ...env(py), ...flags });
    assert.equal(expected.status, 0, expected.stderr);
    assert.equal(expected.stdout.includes("no sessions dir"), scoped, expected.stdout);
    for (const allow of [true, false]) {
      writeFileSync(join(ts, "assets.yaml"), assets);
      const observed = node(argv, ts, {
        ...env(ts),
        ...flags,
        PATH: ts,
        ...(allow ? {} : { AO_ALLOW_PYTHON: "0" }),
      });
      assert.deepEqual(observed, { ...expected, stdout: expected.stdout.replaceAll(py, ts) });
      assert.deepEqual(snapshot(ts), snapshot(py));
    }
  });
}

function writeCache(cwd: string, harness: string, provider: string) {
  const path = discoveryCachePath({ harness, env: env(cwd), cwd });
  const listing = JSON.stringify({
    providers: [{ id: provider, canRunChildTask: true, models: ["m"] }],
  });
  writeFileSync(join(cwd, "offers"), listing);
  const save = runDiscover(["--from", "offers", "--harness", harness], { env: env(cwd), cwd });
  assert.equal(save.exitCode, 0, save.stdout);
  return path;
}

void test("CLI cache injection uses the explicit harness and a synthesized Codex scope", (t) => {
  const { ts, py } = copies(t);
  let cache = "";
  for (const cwd of [ts, py]) {
    writeFileSync(join(cwd, "assets.yaml"), assets);
    writeCache(cwd, "t3", "manual");
    cache = writeCache(cwd, "codex", "route");
  }
  const expected = run(
    "python3",
    ["-I", "-B", orch, "--harness", "codex", "probe", ...common, "--available", "@" + cache],
    py,
  );
  assert.equal(expected.status, 0, expected.stderr);
  assert.ok(expected.stdout.includes("codex: unverified (no sessions dir"), expected.stdout);
  const restore = () => writeFileSync(join(ts, "assets.yaml"), assets);
  const cacheBytes = readFileSync(cache.replace(py, ts));
  for (const explicit of [true, false]) {
    restore();
    const vars = explicit
      ? { ...env(ts), PATH: ts, CODEX_THREAD_ID: "caller" }
      : {
          ...env(ts),
          PATH: ts,
          AGENT_ORCHESTRATION_HARNESS: "",
          T3CODE_THREAD_ID: "",
          CODEX_THREAD_ID: "caller",
        };
    const argv = [...(explicit ? ["--har=codex"] : []), "probe", ...common];
    assert.deepEqual(node(argv, ts, vars), {
      ...expected,
      stdout: expected.stdout.replaceAll(py, ts),
    });
    assert.deepEqual(readFileSync(join(ts, "assets.yaml")), readFileSync(join(py, "assets.yaml")));
    assert.deepEqual(readFileSync(cache.replace(py, ts)), cacheBytes);
  }
});

void test("a foreign cache named by the caller cannot supply offers for a prefixed probe", (t) => {
  const { ts, py } = copies(t);
  for (const cwd of [ts, py]) writeFileSync(join(cwd, "assets.yaml"), assets);
  const foreign = writeCache(ts, "t3", "manual");
  const before = readFileSync(foreign);
  const argv = ["--harness", "codex", "probe", ...common];
  const expected = run("python3", ["-I", "-B", orch, ...argv], py);
  assert.equal(expected.status, 0, expected.stderr);
  assert.ok(expected.stdout.includes("codex: unverified (no sessions dir"), expected.stdout);
  assert.deepEqual(node(argv, ts, { ...env(ts), AO_DISCOVERY_FILE: foreign, PATH: ts }), {
    ...expected,
    stdout: expected.stdout.replaceAll(py, ts),
  });
  assert.deepEqual(readFileSync(foreign), before);
});

void test("CLI retry retains the original prefix and drops bridge-injected options", (t) => {
  const { ts } = copies(t);
  writeFileSync(join(ts, "assets.yaml"), assets);
  writeCache(ts, "codex", "route");
  const argv = ["--har", "  codex  ", "probe", ...common];
  const result = node(argv, ts, { ...env(ts), PATH: ts, NODE_OPTIONS: raceHook, PROBE_RACE: "1" });
  assert.deepEqual(result, {
    status: 1,
    stdout:
      "action: assets changed during write; rerun orch.py --har '  codex  ' probe " +
      common.join(" ") +
      "\n",
    stderr: "",
  });
  assert.equal(readFileSync(join(ts, "sampler-calls"), "utf8"), "sample\n");
});

void test("an injected cache that changes harness before dispatch defers with the original argv", async (t) => {
  const { ts } = copies(t);
  writeFileSync(join(ts, "assets.yaml"), assets);
  const cache = writeCache(ts, "codex", "route");
  const replacement = { ...json(readFileSync(cache, "utf8")), harness: "t3" };
  const argv = ["--har=codex", "probe", ...common];
  const vars = env(ts);
  const answer = await runNodePorted(argv, {
    env: vars,
    cwd: ts,
    stdout: noIO,
    stderr: noIO,
    beforeRun: (args, opts) => {
      const admitted = applyDiscoveryBridge(args, opts);
      writeFileSync(cache, JSON.stringify(replacement));
      return admitted;
    },
  });
  assert.equal(answer, undefined);
  assert.deepEqual(JSON.parse(readFileSync(cache, "utf8")), replacement);
  assert.equal(readFileSync(join(ts, "assets.yaml"), "utf8"), assets);
  assert.ok(!existsSync(join(ts, "assets.yaml.lock.sqlite")));
  assert.deepEqual(prepareBridgeArgv(argv, { env: vars, cwd: ts }), { status: "run", argv });
});

void test("a deferred prefixed CLI form never reaches the probe sampler", (t) => {
  const { ts } = copies(t);
  const before = snapshot(ts);
  const result = node(
    ["--harness=t3", "probe", "--available=codex:m", "--idempotency-key=fixture"],
    ts,
    { ...env(ts), PATH: ts, AO_ALLOW_PYTHON: "0", NODE_OPTIONS: raceHook },
  );
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stderr.includes("probe --idempotency-key needs Python"), result.stderr);
  assert.deepEqual(snapshot(ts), before);
});

void test("an ambiguous separate harness value keeps the no-Python probe refusal", (t) => {
  const { ts } = copies(t);
  const before = snapshot(ts);
  const result = node(["--harness", "-3", "probe"], ts, {
    ...env(ts),
    PATH: ts,
    AO_ALLOW_PYTHON: "0",
    NODE_OPTIONS: raceHook,
  });
  assert.deepEqual(result, {
    status: 1,
    stdout: "",
    stderr:
      "error: --harness\naction: this orch probe call is not ported to the engine; " +
      "rerun with AO_ALLOW_PYTHON unset so Python answers\n",
  });
  assert.deepEqual(snapshot(ts), before);
});

void test("unmodelled forms defer before dispatch or discovery and preserve the prefix", async (t) => {
  const { ts } = copies(t);
  const vars = env(ts);
  const effect = t.mock.fn(noIO);
  const before = snapshot(ts);
  for (const argv of [
    ["--h=codex", "probe", ...live],
    ["--harness", "-3oops", "probe", ...live],
    ["--harness=codex", "probe", "--idempotency-key=fixture"],
    ["--harness=codex", "probe", "--capabilities", "--provider=route"],
  ]) {
    assert.equal(
      await runNodePorted(argv, {
        env: vars,
        cwd: ts,
        read: effect,
        beforeRun: effect,
        load: effect,
      }),
      undefined,
    );
    assert.deepEqual(prepareBridgeArgv(argv, { env: vars, cwd: ts, read: effect }), {
      status: "run",
      argv,
    });
  }
  assert.equal(effect.mock.callCount(), 0);
  assert.deepEqual(snapshot(ts), before);
});

void test("automatic capture is reserved for fallback and runs once with the requested harness", async (t) => {
  const { ts } = copies(t);
  const capture = join(ts, "capture");
  const adapter = join(ts, "adapter");
  const trace = join(ts, "python-argv");
  const cache = discoveryCachePath({ harness: "custom", cwd: ts, env: env(ts) });
  writeFileSync(
    adapter,
    `#!/bin/sh
printf 'capture\\n' >> "${capture}"
printf '%s' '{"providers":[{"id":"codex","canRunChildTask":true,"models":["m"]}]}'
`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(ts, "assets.yaml"),
    assets + `harnesses: {custom: {discovery_command: [${JSON.stringify(adapter)}]}}\n`,
  );
  writeFileSync(join(ts, "python3"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${trace}"\nexit 43\n`, {
    mode: 0o700,
  });
  const argv = ["--har=custom", "probe", "--now=unmodelled-clock"];
  const vars = { ...env(ts), PATH: ts, AO_OFFLINE: "0" };
  const before = snapshot(ts);
  assert.equal(await runNodePorted(argv, { env: vars, cwd: ts }), undefined);
  assert.deepEqual(snapshot(ts), before);
  assert.deepEqual(node(argv, ts, vars), { status: 43, stdout: "", stderr: "" });
  assert.equal(readFileSync(capture, "utf8"), "capture\n");
  assert.deepEqual(readFileSync(trace, "utf8").trimEnd().split("\n").slice(-5), [
    ...argv,
    "--available",
    "@" + cache,
  ]);
  assert.ok(!existsSync(join(ts, "assets.yaml.lock.sqlite")));
});
