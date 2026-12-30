import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  assets,
  cwd,
  effects,
  flags,
  home,
  log,
  options,
  receipt,
  request,
  state,
} from "../tooling/tests/rpc-key-fixture.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const query = { jsonrpc: "2.0", method: "query", id: 1, params: { command: "severity" } };
const isolated = { AO_ENGINE: undefined, PATH: home };
const mutation = { ...log(), params: { command: "log", argv: flags } };

function run(input: string | Buffer, env: NodeJS.ProcessEnv = {}) {
  const alone = env.PATH === home;
  if (alone && !existsSync(join(home, "engine", "src"))) {
    mkdirSync(join(home, "engine"));
    const skill = join(home, "skills", "agent-orchestration");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), '---\nmetadata:\n  version: "1.2.3"\n---\n');
    for (const name of ["src", "contracts", "package.json"])
      symlinkSync(new URL("../" + name, import.meta.url), join(home, "engine", name));
  }
  const entry = alone ? join(home, "engine", "src", "cli.ts") : cli;
  const { error, status, stdout, stderr } = spawnSync(process.execPath, [entry, "--rpc"], {
    ...options,
    env: {
      ...options.env,
      AO_ENGINE: "python",
      XDG_RUNTIME_DIR: home,
      NODE_OPTIONS: alone ? "--preserve-symlinks --preserve-symlinks-main" : "",
      ...env,
    },
    encoding: "utf8",
    input,
  });
  assert.ifError(error);
  return { status, stdout, stderr };
}

void test("direct Node RPC preserves single-document framing, ids and silent notifications", () => {
  const notice = { ...query, id: undefined };
  const inputs = [
    JSON.stringify(query, null, 2) + "\r\n",
    JSON.stringify(notice),
    JSON.stringify([notice, notice]),
    JSON.stringify([notice, { ...query, id: "ñ🌳" }, { ...query, id: null }, {}, null]),
    '[{"jsonrpc":"2.0","method":"missing","id":9007199254740993},{"jsonrpc":"2.0","method":"missing","id":-0.0}]',
    JSON.stringify([
      { ...query, jsonrpc: "1" },
      { ...query, method: 1 },
      { ...query, id: {} },
    ]),
    "[]",
    Buffer.from([255]),
    JSON.stringify(mutation) + "\n{}",
  ];
  for (const input of inputs) {
    const python = run(input);
    assert.equal(python.status, 0, python.stderr);
    assert.deepEqual(run(input, isolated), python);
  }
  assert.equal(effects(), 0);
});

void test("TS is the default, and environment, config and argument pins select Python", () => {
  const input = JSON.stringify(query);
  const unavailable = run(input, { PATH: home });
  assert.equal(unavailable.status, 1);
  assert.ok(unavailable.stdout.includes("Cannot start Python dispatcher"));
  const answer = run(input);
  for (const AO_ENGINE of [undefined, "", "ts", "hybrid"])
    assert.deepEqual(run(input, { PATH: home, AO_ENGINE }), answer);
  const badEngine = run(input, { PATH: home, AO_ENGINE: "TS" });
  assert.equal(badEngine.status, 1);
  assert.ok(badEngine.stdout.includes("-32000"));
  assert.ok(badEngine.stdout.includes("action:"));
  for (const AO_ENGINE of [undefined, "ts"])
    assert.deepEqual(
      run(input, { PATH: home, AO_ENGINE, AO_DAEMON_BACKEND: "python" }),
      unavailable,
    );
  writeFileSync(assets, "preferences:\n  runtime:\n    engine: hybrid\n");
  assert.deepEqual(run(input, isolated), answer);
  writeFileSync(assets, "preferences:\n  runtime:\n    engine: ts\n");
  assert.deepEqual(run(input, isolated), answer);
  const config = "preferences:\n  runtime:\n    engine: python\n";
  writeFileSync(join(cwd, "pin.yaml"), config);
  for (const argv of [["--assets", "pin.yaml"], ["--assets=pin.yaml"]])
    assert.deepEqual(
      run(JSON.stringify({ ...query, params: { ...query.params, argv } }), isolated),
      unavailable,
    );
  writeFileSync(assets, config);
  assert.deepEqual(run(input, isolated), unavailable);
  writeFileSync(assets, "preferences:\n  runtime:\n    slice_overrides:\n      severity: python\n");
  const other = { ...query, params: { command: "classify" } };
  assert.deepEqual(run(JSON.stringify([other, { ...query, id: 2 }]), isolated), unavailable);
  assert.deepEqual(
    run(JSON.stringify({ ...query, id: false }), isolated),
    run(JSON.stringify({ ...query, id: false })),
  );
});

void test("pre-effect defer hands the entire original batch to Python once", () => {
  const deferred = { ...query, params: { command: "surface", argv: ["--unknown"] } };
  const raw = JSON.stringify([log(), deferred], null, 2) + "\n";
  writeFileSync(join(home, "python3"), '#!/bin/sh\ncat >> "$HOME/raw"\n', { mode: 0o700 });
  assert.deepEqual(run(raw, { AO_ENGINE: "ts" }), { status: 0, stdout: "", stderr: "" });
  assert.equal(readFileSync(join(home, "raw"), "utf8"), raw);
  assert.equal(effects(), 0);
  assert.equal(existsSync(receipt()), false);
});

void test("an all-ported mixed batch runs in TS without spawning Python", () => {
  const raw = JSON.stringify([log(), { ...query, id: 2 }], null, 2) + "\n";
  writeFileSync(join(home, "python3"), '#!/bin/sh\necho SPAWN >> "$HOME/raw"\nexit 99\n', {
    mode: 0o700,
  });
  const res = run(raw, { AO_ENGINE: "ts" });
  if (!existsSync("/usr/bin/flock")) {
    assert.equal(res.status, 99);
    assert.equal(effects(), 0);
    return;
  }
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(join(home, "raw")), false);
  const replies = JSON.parse(res.stdout) as { id: number; result?: unknown }[];
  assert.equal(replies.length, 2);
  assert.equal(replies[0]?.id, 1);
  assert.equal(replies[1]?.id, 2);
  assert.equal(effects(), 1);
});

void test("a completed mutation notification writes once, with the caller's relative assets", () => {
  const input = JSON.stringify({ ...mutation, id: undefined });
  mkdirSync(join(cwd, "selected"));
  writeFileSync(join(cwd, "selected/assets.yaml"), readFileSync(assets));
  const env = {
    ...isolated,
    AO_NO_DAEMON: "1",
    AGENT_ORCHESTRATION_ASSETS: "selected/assets.yaml",
  };
  assert.deepEqual(run(input, env), { status: 0, stdout: "", stderr: "" });
  assert.equal(effects(), 0);
  assert.equal(
    readFileSync(join(cwd, "selected/ledger.jsonl"), "utf8").trim().split("\n").length,
    1,
  );
});

void test("keyed log replay crosses the Node and Python direct routes", () => {
  const input = JSON.stringify(log());
  const ts = run(input, isolated);
  if (!existsSync("/usr/bin/flock")) {
    assert.deepEqual(ts, run(input, { PATH: home }));
    assert.equal(effects(), 0);
    assert.equal(existsSync(receipt()), false);
    return;
  }
  assert.equal(ts.status, 0, ts.stderr);
  assert.equal(effects(), 1);
  assert.deepEqual(run(input), ts);
  assert.equal(effects(), 1);
});

void test("a keyed item updates the plan once without Python or bridge", () => {
  const plan = join(state, "plans", "harvest.md");
  unlinkSync(plan + ".dispatch.json");
  writeFileSync(join(home, "git"), "#!/bin/sh\nexit 128\n", { mode: 0o700 });
  const input = JSON.stringify(
    request("item", ["harvest", "item-7", "--state", "in progress", "--note", "otoño"]),
  );
  const before = readFileSync(plan, "utf8");
  const ts = run(input, isolated);
  if (!existsSync("/usr/bin/flock")) {
    assert.deepEqual(ts, run(input, { PATH: home }));
    assert.equal(readFileSync(plan, "utf8"), before);
    assert.equal(existsSync(receipt()), false);
    return;
  }
  assert.equal(ts.status, 0, ts.stderr);
  assert.ok(readFileSync(plan, "utf8").includes("in progress"));
  const inode = statSync(plan).ino;
  assert.deepEqual(run(input), ts);
  assert.equal(statSync(plan).ino, inode);
});

void test("a deferred query retains Python diagnostics and missing-interpreter behavior", () => {
  const raw = JSON.stringify({ ...query, params: { command: "surface", argv: ["--unknown"] } });
  const python = run(raw);
  assert.equal(python.status, 0, python.stderr);
  assert.ok(python.stdout.includes("-32602"));
  assert.deepEqual(run(raw, { AO_ENGINE: "ts" }), python);
  assert.deepEqual(run(raw, isolated), run(raw, { PATH: home }));
});

function substitute(module: string, source: string) {
  const hook = `import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      if (url.endsWith(${JSON.stringify(module)}))
        return { format: "module", source: ${JSON.stringify(source)}, shortCircuit: true };
      return next(url, context);
    }});`;
  return "--import=data:text/javascript," + encodeURIComponent(hook);
}

void test("a damaged reply after a write is terminal", () => {
  const source = `import { appendFileSync } from "node:fs";
    export function executeRpc() { appendFileSync("writes", "1"); return "{"; }`;
  const result = run(JSON.stringify(mutation), {
    AO_ENGINE: "ts",
    NODE_OPTIONS: substitute("/rpc-executor.ts", source),
  });
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes("Check history before retrying"));
  assert.equal(readFileSync(join(cwd, "writes"), "utf8"), "1");
  assert.equal(effects(), 0);
});

void test("enabled daemon owns eligible calls and keeps unkeyed mutations local", () => {
  writeFileSync(assets, "preferences:\n  daemon:\n    mode: on\n");
  const source = `export function remote() { return '{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"daemon sentinel"}}'; }`;
  const env = { AO_ENGINE: "ts", NODE_OPTIONS: substitute("/daemon-checkout.ts", source) };
  assert.ok(run(JSON.stringify(query), env).stdout.includes("daemon sentinel"));
  assert.ok(run(JSON.stringify(log()), env).stdout.includes("daemon sentinel"));
  assert.equal(effects(), 0);
  assert.equal(run(JSON.stringify(mutation), env).status, 0);
  assert.equal(effects(), 1);
});

for (const params of [
  { command: "classify", argv: [] },
  { command: "classify", argv: ["--size", "-1"] },
  { command: "severity", harness: "--bad" },
]) {
  void test("direct RPC preserves Python usage colors for " + JSON.stringify(params), () => {
    const input = JSON.stringify({ ...query, params });
    for (const color of [{ FORCE_COLOR: "1" }, { FORCE_COLOR: "0", NO_COLOR: "" }]) {
      const python = run(input, color);
      assert.equal(python.status, 0, python.stderr);
      assert.ok(python.stdout.includes("-32602"));
      assert.deepEqual(run(input, { ...color, AO_ENGINE: "ts" }), python);
    }
    const plain = { FORCE_COLOR: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" };
    const expected = run(input, plain);
    assert.equal(expected.status, 0, expected.stderr);
    assert.deepEqual(run(input, { ...plain, ...isolated }), expected);
  });
}

for (const argv of [[], ["--assets", "pin.yaml"], ["--assets=pin.yaml"]]) {
  void test("Python pins precede invalid harness diagnostics " + JSON.stringify(argv), () => {
    const input = JSON.stringify({ ...query, params: { ...query.params, harness: "--bad", argv } });
    writeFileSync(
      argv.length ? join(cwd, "pin.yaml") : assets,
      "preferences:\n  runtime:\n    slice_overrides:\n      severity: python\n",
    );
    const missing = run(input, { PATH: home });
    assert.equal(missing.status, 1);
    assert.ok(missing.stdout.includes("Cannot start Python dispatcher"));
    assert.deepEqual(run(input, isolated), missing);
  });
}
