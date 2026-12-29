import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, direct, isolate } from "../tooling/daemon-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";
import { record } from "./contracts.ts";
import { describe } from "./mcp/describe.ts";

type Reply = {
  result?: { status: number; stdout: string; stderr: string };
  error?: { code: number };
};
type Health = { result: { pid: number; worker_pid: number; ts_backend?: boolean } };

const call = (command: string, argv: string[] = [], method = "query", cwd?: string) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params: { command, argv },
  ...(cwd === undefined ? {} : { cwd }),
});
const runtime = (text: string) => "preferences:\n  runtime:\n    " + text + "\n";
const daemonOn = "preferences:\n  daemon:\n    mode: on\n";

async function setup(t: TestContext) {
  const { dir, start } = isolate(t);
  cpSync("contracts", dir + "/engine/contracts", { recursive: true });
  const settings = (extra = "") => writeFileSync(dir + "/assets.yaml", daemonOn + extra);
  settings();
  const { remote } = await client(dir);
  const ask = async (request: unknown) =>
    JSON.parse((await remote(JSON.stringify(request), undefined, 30_000)) ?? "null") as unknown;
  const boot = async () => {
    const child = start();
    await once(child.stdout, "data", { signal: AbortSignal.timeout(20_000) });
    return async () => {
      const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) });
      child.kill();
      await closed;
    };
  };
  return { dir, settings, ask, boot };
}

/** A bridge that names itself, so a reply shows which engine wrote it. */
function markPython(dir: string) {
  writeFileSync(
    dir + "/engine/bridge.py",
    `import json, sys
for line in sys.stdin:
    raw = line.rstrip().split("\\t")[-1]
    req = json.loads(raw)
    one = lambda r: dict(jsonrpc="2.0", id=r["id"], result=dict(status=0, stdout="py", stderr=""))
    print(json.dumps([one(r) for r in req] if isinstance(req, list) else one(req)), flush=True)
`,
  );
}

await test("the daemon starts on TypeScript unless a variable or a pin says Python", async (t) => {
  const { settings, ask, boot } = await setup(t);
  const cases: [string | undefined, string | undefined, string, boolean][] = [
    [undefined, undefined, "", true],
    ["", "", "", true],
    [undefined, "ts", "", true],
    [undefined, undefined, "  runtime:\n    engine: ts\n", true],
    ["ts", "python", "  runtime:\n    engine: python\n", true],
    [undefined, "python", "", false],
    [undefined, "hybrid", "", true],
    ["python", undefined, "", false],
    ["python", "ts", "", false],
    [undefined, undefined, "  runtime:\n    engine: python\n", false],
    [undefined, undefined, "  runtime:\n    engine: hybrid\n", true],
    [undefined, undefined, "    durability: on\n", true],
  ];
  for (const [backend, engine, extra, ts] of cases) {
    const label = JSON.stringify([backend, engine, extra]);
    delete process.env.AO_DAEMON_BACKEND;
    delete process.env.AO_ENGINE;
    if (backend !== undefined) process.env.AO_DAEMON_BACKEND = backend;
    if (engine !== undefined) process.env.AO_ENGINE = engine;
    settings(extra);
    const stop = await boot();
    const { result } = (await ask({ jsonrpc: "2.0", id: 1, method: "daemon.health" })) as Health;
    assert.equal(result.ts_backend, ts ? true : undefined, label);
    assert.equal(result.worker_pid === result.pid, ts, label);
    await stop();
  }
});

function fullTree(dir: string): Map<string, Buffer | null> {
  const out = new Map<string, Buffer | null>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const path = entry.parentPath + "/" + entry.name;
    out.set(path, entry.isFile() ? readFileSync(path) : null);
  }
  return out;
}

function treeDiff(before: Map<string, Buffer | null>, after: Map<string, Buffer | null>): string[] {
  const changed: string[] = [];
  for (const [k, v] of after) {
    const prev = before.get(k);
    if (
      prev === undefined ||
      (v === null) !== (prev === null) ||
      (v !== null && prev !== null && !v.equals(prev))
    )
      changed.push("+" + k);
  }
  for (const k of before.keys()) if (!after.has(k)) changed.push("-" + k);
  return changed;
}

await test("the daemon refuses to start on settings it cannot honour without writing to HOME", async (t) => {
  const { dir, settings } = await setup(t);
  const python = "  runtime:\n    engine: python\n";
  const cases: [Record<string, string>, string, string][] = [
    [{ AO_ENGINE: "TS" }, "", "action: unset AO_ENGINE or use python, hybrid or ts"],
    [{ AO_ENGINE: "HyBrId" }, "", "action: unset AO_ENGINE or use python, hybrid or ts"],
    [{ AO_ENGINE: "node" }, "", "action: unset AO_ENGINE or use python, hybrid or ts"],
    [{ AO_DAEMON_BACKEND: "TS" }, "", "action: unset AO_DAEMON_BACKEND or use ts or python"],
    [{}, "  runtime:\n    engine: node\n", "action: set preferences.runtime.engine to python"],
    [{}, "  runtime:\n    engine: HyBrId\n", "action: set preferences.runtime.engine to python"],
    [
      { AO_ALLOW_PYTHON: "0", AO_ENGINE: "python" },
      "    durability: on\n",
      "action: remove the Python engine pin",
    ],
    [
      { AO_ALLOW_PYTHON: "0" },
      "    durability: on\n" + python,
      "action: remove the Python engine pin",
    ],
    [
      { AO_ALLOW_PYTHON: "0", AO_DAEMON_BACKEND: "python" },
      "    durability: on\n",
      "action: unset AO_DAEMON_BACKEND",
    ],
    [{}, "    durability: maybe\n", "action: set preferences.daemon.durability to off or on"],
    [{}, "    group_commit_ms: 26\n", "action: set preferences.daemon.group_commit_ms"],
    [{ AO_LANE2_MAX_WORKERS: "0" }, "    durability: on\n", "action: set AO_LANE2_MAX_WORKERS"],
  ];
  for (const [extra, assets, action] of cases) {
    settings(assets);
    const before = fullTree(dir);
    const args = [dir + "/engine/src/cli.ts", "daemon", "--foreground"];
    const env = { ...process.env, ...extra };
    const run = spawnSync(process.execPath, args, {
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(run.status, 1, JSON.stringify([extra, assets, run.stderr]));
    assert.ok(run.stderr.includes(action), run.stderr);
    assert.deepEqual(
      treeDiff(before, fullTree(dir)),
      [],
      `rejected startup modified HOME: ${JSON.stringify([extra, assets])}`,
    );
  }
});

await test("each caller's rollback and pins reach Python through a default daemon", async (t) => {
  const { dir, settings, ask, boot } = await setup(t);
  markPython(dir);
  const work = dir + "/work";
  mkdirSync(work);
  writeFileSync(work + "/pin.yaml", runtime("engine: python"));
  writeFileSync(work + "/ts.yaml", runtime("engine: ts"));
  await boot();
  const python = async (request: unknown) => {
    const reply = JSON.stringify(await ask(request));
    assert.ok(reply.includes('"result"'), reply);
    return reply.includes('"py"');
  };
  const severity = call("severity");
  const slow = call("land-check", ["--help"], "mutate");
  assert.equal(await python(severity), false);
  assert.equal(await python(slow), false);
  assert.equal(await python(call("severity", ["--assets", "ts.yaml"], "query", work)), false);
  // The path is relative to the caller's directory, not to the daemon's.
  for (const argv of [["--assets", "pin.yaml"], ["--assets=pin.yaml"]])
    assert.equal(await python(call("severity", argv, "query", work)), true);
  for (const [name, value] of [
    ["AO_ENGINE", "python"],
    ["AO_DAEMON_BACKEND", "python"],
    ["PYTHONIOENCODING", "ascii"],
  ] as const) {
    process.env[name] = value;
    assert.equal(await python(severity), true, name + "=" + value);
    assert.equal(await python(slow), true, name + "=" + value);
    delete process.env[name];
  }
  process.env.AO_ENGINE = "hybrid";
  assert.equal(await python(severity), false);
  assert.equal(await python(slow), false);
  assert.equal(await python(call("board", ["--json"])), true);
  process.env.AO_ALLOW_PYTHON = "0";
  assert.equal(await python(severity), false);
  delete process.env.AO_ALLOW_PYTHON;
  delete process.env.AO_ENGINE;
  // An edit applies to the next call, without a restart.
  settings("  runtime:\n    slice_overrides:\n      severity: python\n");
  assert.equal(await python(severity), true);
  assert.equal(await python(slow), false);
  assert.equal(await python([call("classify", ["--help"]), severity]), true);
  settings();
  assert.equal(await python(severity), false);
});

await test("describe reads the ten Python-formatted helps through a default daemon", async (t) => {
  const { ask, boot } = await setup(t);
  await boot();
  const names = "board decide failure plan policy prod-check report scope usage worktrees".split(
    " ",
  );
  for (const name of names) {
    const expected = JSON.parse(direct(JSON.stringify(call(name, ["--help"])))) as unknown;
    const oracle = await describe(name, () => Promise.resolve(expected as Record<string, unknown>));
    const found = await describe(name, ask);
    assert.deepEqual(found, oracle);
    assert.ok(String(found.usage).startsWith("usage: "), name);
    assert.ok(Array.isArray(found.options) && found.options.every(record), name);
    assert.ok(found.options.length > 0, name);
    assert.ok(Array.isArray(found.arguments), name);
  }
});

await test("a restart, a rollback and a direct Python client share each receipt", async (t) => {
  // capability: keyed writes require flock
  if (!existsSync("/usr/bin/flock")) return t.skip("keyed writes require flock");
  const { dir, ask, boot } = await setup(t);
  const flags = "--event friction --ref demo --note note --repo orchard".split(" ");
  const log = (key: string) => call("log", [...flags, "--idempotency-key=" + key], "mutate", dir);
  const rows = () =>
    readFileSync(dir + "/ledger.jsonl", "utf8")
      .trim()
      .split("\n").length;
  // The fingerprint holds the working directory, so the Python client runs in the caller's.
  const bridge = process.cwd() + "/bridge.py";
  const viaPython = (key: string) => {
    const input = JSON.stringify(log(key));
    const done = spawnSync("python3", ["-I", bridge], { cwd: dir, input, encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(done.stdout) as unknown;
  };
  const ok = (reply: unknown) => assert.equal((reply as Reply).result?.status, 0);

  let stop = await boot();
  const first = await ask(log("one"));
  ok(first);
  assert.deepEqual(viaPython("one"), first);
  const second = viaPython("two");
  ok(second);
  assert.deepEqual(await ask(log("two")), second);
  assert.equal(rows(), 2);

  // Python and the TypeScript daemon race for one key.
  const code = `import subprocess,sys
kids=[subprocess.Popen([sys.executable,"-I",sys.argv[2]],stdin=subprocess.PIPE) for _ in range(2)]
for kid in kids: kid.stdin.write(sys.argv[1].encode()); kid.stdin.close()
sys.exit(max(kid.wait() for kid in kids))`;
  const racers = spawn("python3", ["-c", code, JSON.stringify(log("race")), bridge], {
    cwd: dir,
    stdio: "ignore",
  });
  const done = once(racers, "close", { signal: AbortSignal.timeout(30_000) });
  const raced = await ask(log("race"));
  assert.deepEqual(await done, [0, null]);
  ok(raced);
  assert.equal(rows(), 3);

  await stop();
  stop = await boot();
  assert.deepEqual(await ask(log("one")), first);
  await stop();
  process.env.AO_DAEMON_BACKEND = "python";
  await boot();
  for (const [key, reply] of [
    ["one", first],
    ["two", second],
    ["race", raced],
  ] as const)
    assert.deepEqual(await ask(log(key)), reply);
  assert.equal(rows(), 3);
  assert.equal(readdirSync(dir + "/.idempotency").filter((n) => n.endsWith(".json")).length, 3);
});
