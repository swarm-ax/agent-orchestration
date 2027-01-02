// What a checkout daemon tolerates and refuses between its start and its first watch
// (#3797 review, round 1).
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import process from "node:process";
import test, { type TestContext } from "node:test";

import { client, isolate } from "../tooling/daemon-fixture.ts";
import { socketPath } from "./daemon-checkout.ts";

const q = (value: string) => JSON.stringify(value);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function prepare(t: TestContext, python = false) {
  const { dir, start } = isolate(t);
  if (python) process.env.AO_DAEMON_BACKEND = "python";
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  async function boot(hook = "") {
    writeFileSync(
      dir + "/hook.cjs",
      `const fs = require("node:fs"); delete process.env.NODE_OPTIONS;\n${hook}\n`,
    );
    process.env.NODE_OPTIONS = "--require=" + dir + "/hook.cjs";
    const child = start();
    delete process.env.NODE_OPTIONS;
    const closed = once(child, "close", { signal: AbortSignal.timeout(15_000) });
    closed.catch(() => undefined);
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    await Promise.race([once(child.stdout, "data"), closed]).catch(() => undefined);
    assert.ok(output.startsWith("listening "), "not started: " + child.errors);
    return {
      child,
      async stays() {
        await sleep(400);
        assert.equal(child.exitCode, null, child.errors);
        assert.equal(child.errors, "");
      },
      async closes(path: string) {
        // On the time limit the process still runs, and the assertion says so.
        await closed.catch(() => undefined);
        assert.equal(child.exitCode, 0, child.errors);
        assert.ok(child.errors.includes("Source changed at " + q(path)), child.errors);
      },
      async stop() {
        child.kill();
        await closed;
      },
    };
  }
  return { dir, boot, scripts: dir + "/skills/agent-orchestration/scripts" };
}

const hookOnce = (owner: string, name: string, action: string, after = false) => `
{ const owner = ${owner}; const orig = owner.${name}; let done = false;
owner.${name} = function (...args) {
  const act = () => { if (!done) { done = true; ${action} } };
  if (${!after}) act();
  const result = orig.apply(this, args);
  if (${after}) act();
  return result;
}; }`;
const beforeWatch = (action: string) => hookOnce("fs", "watch", action);
const whilePythonLoads = (action: string) =>
  hookOnce('require("node:child_process")', "spawn", action, true);
const backdatedEdit = (file: string) =>
  `fs.appendFileSync(${q(file)}, "\\n"); fs.utimesSync(${q(file)}, 1, 1);`;

await test("a source chmod before the first watch is harmless, a back-dated edit is not", async (t) => {
  const { dir, boot } = prepare(t);
  const file = dir + "/engine/src/cli.ts";
  const kept = await boot(beforeWatch(`fs.chmodSync(${q(file)}, 0o640);`));
  await kept.stays();
  await kept.stop();
  await (await boot(beforeWatch(backdatedEdit(file)))).closes(file);
  // Each field of the identity alone: length, time, inode.
  const fixed = `fs.utimesSync(${q(file)}, 5, 5);`;
  const next = dir + "/next.ts";
  copyFileSync(file, next);
  utimesSync(next, 5, 5);
  for (const change of [
    `fs.appendFileSync(${q(file)}, "\\n"); ${fixed}`,
    `fs.utimesSync(${q(file)}, 6, 6);`,
    `fs.truncateSync(${q(next)}, fs.statSync(${q(file)}).size); fs.utimesSync(${q(next)}, 5, 5);
fs.renameSync(${q(next)}, ${q(file)});`,
  ]) {
    utimesSync(file, 5, 5);
    await (await boot(beforeWatch(change))).closes(file);
  }
});

await test("a source that changed exactly at the process start stops the daemon", async (t) => {
  const { dir, boot } = prepare(t);
  const newest = `let newest = 0;
for (const name of ["", ...fs.readdirSync(${q(dir + "/engine/src")}, { recursive: true })]) {
  const path = ${q(dir + "/engine/src")} + (name && "/" + name);
  const { ctimeMs } = fs.lstatSync(path);
  if (ctimeMs > newest) newest = ctimeMs;
}
Object.defineProperty(performance, "timeOrigin", { value: newest });`;
  const daemon = await boot(newest);
  await once(daemon.child, "close", { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  assert.equal(daemon.child.exitCode, 0, daemon.child.errors);
  assert.ok(daemon.child.errors.includes("Source changed at "), daemon.child.errors);
});

await test("edits while the Python worker loads stop the daemon, chmod and its cache do not", async (t) => {
  const { dir, boot, scripts } = prepare(t, true);
  const bridge = dir + "/engine/bridge.py";
  const script = scripts + "/orch.py";
  const kept = await boot(
    // The worker reads its sources after the snapshot, so what happens earlier is not stale.
    `fs.chmodSync(${q(script)}, 0o600);` +
      whilePythonLoads(`fs.chmodSync(${q(script)}, 0o640); fs.chmodSync(${q(bridge)}, 0o640);
fs.mkdirSync(${q(scripts + "/__pycache__")}, { recursive: true });`),
  );
  await kept.stays();
  await kept.stop();
  await (await boot(whilePythonLoads(backdatedEdit(script)))).closes(script);
  const added = scripts + "/added.py";
  await (await boot(whilePythonLoads(`fs.writeFileSync(${q(added)}, "");`))).closes(added);
  const replaced = `fs.renameSync(${q(scripts)}, ${q(dir + "/old")}); fs.mkdirSync(${q(scripts)});
for (const name of fs.readdirSync(${q(dir + "/old")}))
  fs.renameSync(${q(dir + "/old/")} + name, ${q(scripts + "/")} + name);`;
  await (await boot(whilePythonLoads(replaced))).closes(scripts);
  await (await boot(whilePythonLoads(`fs.rmSync(${q(bridge)});`))).closes(bridge);
});

await test("a linked bridge.py and a linked script ignore chmod, and the bridge stops on an edit", async (t) => {
  const { dir, boot, scripts } = prepare(t, true);
  const bridge = dir + "/engine/bridge.py";
  const external = dir + "/engine/external.py";
  renameSync(bridge, external);
  symlinkSync("external.py", bridge);
  symlinkSync(".", scripts + "/self");
  writeFileSync(dir + "/helper.py", "");
  symlinkSync(dir + "/helper.py", scripts + "/helper.py");
  const daemon = await boot();
  chmodSync(bridge, 0o640);
  chmodSync(scripts + "/helper.py", 0o640);
  await daemon.stays();
  appendFileSync(external, "\n");
  await daemon.closes(bridge);
});

await test("scripts/ rotated after Python first ran from it refuses the next request", async (t) => {
  const { dir, boot, scripts } = prepare(t);
  const skill = dir + "/skills/agent-orchestration";
  for (const name of ["scripts-a", "scripts-b"]) {
    mkdirSync(`${skill}/${name}`);
    writeFileSync(`${skill}/${name}/orch.py`, "");
  }
  rmSync(scripts, { recursive: true });
  writeFileSync(
    dir + "/engine/bridge.py",
    `import json, sys
for line in sys.stdin.buffer:
    req = json.loads(line.split(b"\\t", 1)[1])
    print(json.dumps({"jsonrpc": "2.0", "id": req.get("id"), "result": {"status": 0, "stdout": "py", "stderr": ""}}, separators=(",", ":")), flush=True)
`,
  );
  const { child } = await boot();
  const copy = await client(dir);
  symlinkSync("scripts-a", scripts);
  const params = { command: "probe", argv: ["--fixture-force-python", "--idempotency-key=k-rot"] };
  const mutate = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "mutate", params });
  assert.ok(((await copy.remote(mutate, undefined, 10_000)) ?? "").includes('"stdout":"py"'));
  symlinkSync("scripts-b", scripts + ".next");
  renameSync(scripts + ".next", scripts);
  await sleep(300);
  assert.equal(child.exitCode, null, "no watch covers the link itself: " + child.errors);
  const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) });
  const socket = createConnection(socketPath());
  socket.on("error", () => undefined);
  socket.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "daemon.health" }) + "\n");
  await closed.catch(() => undefined);
  assert.equal(child.exitCode, 0, child.errors);
});
