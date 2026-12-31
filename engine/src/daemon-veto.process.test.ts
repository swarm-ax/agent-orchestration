import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import process from "node:process";
import test from "node:test";

import { client, isolate } from "../tooling/daemon-fixture.ts";
import { LanePool } from "./daemon-lanes.ts";

const query = (command: string, ...argv: string[]) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "query",
  params: { command, argv },
});

/** Each place where a daemon picks Python: the request, and the daemon and caller settings for it. */
const places: Record<
  "typescript" | "python",
  [place: string, request: object, caller: Record<string, string>][]
> = {
  typescript: [
    ["a fast request pinned to Python", query("severity"), { AO_ENGINE: "python" }],
    ["a slow request pinned to Python", query("scope", "--help"), { AO_ENGINE: "python" }],
    ["a fast request that TypeScript defers", query("surface", "--unknown"), {}],
    ["a slow request that a TypeScript worker defers", query("scope", "--unknown"), {}],
    ["a repeat of that request, which reuses the Python worker", query("scope", "--unknown"), {}],
  ],
  python: [
    ["the primary worker of a Python daemon", query("severity"), {}],
    ["a slow request of a Python daemon", query("scope", "--help"), {}],
  ],
};

await test("AO_ALLOW_PYTHON=0 in the daemon or in the caller keeps every daemon route off Python", async (t) => {
  const { dir, start } = isolate(t);
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  // A bridge that names itself, so a reply shows which engine wrote it.
  writeFileSync(
    dir + "/engine/bridge.py",
    `import json, sys
for line in sys.stdin:
    done = dict(status=0, stdout="from python", stderr="")
    print(json.dumps(dict(jsonrpc="2.0", id=1, result=done)), flush=True)
`,
  );
  const { remote } = await client(dir);
  const ask = async (request: object, env: Record<string, string>) => {
    Object.assign(process.env, env);
    try {
      return (await remote(JSON.stringify(request), undefined, 30_000)) ?? "no reply";
    } finally {
      for (const name of Object.keys(env)) delete process.env[name];
    }
  };
  for (const backend of ["typescript", "python"] as const)
    for (const daemon of [{}, { AO_ALLOW_PYTHON: "0" }]) {
      const settings = {
        ...daemon,
        ...(backend === "python" ? { AO_DAEMON_BACKEND: "python" } : {}),
      };
      Object.assign(process.env, settings);
      const child = start();
      for (const name of Object.keys(settings)) delete process.env[name];
      await once(child.stdout, "data", { signal: AbortSignal.timeout(20_000) });
      // The open call goes first, so a Python worker that could be reused is waiting.
      for (const caller of [{}, { AO_ALLOW_PYTHON: "0" }])
        for (const [place, request, env] of places[backend]) {
          const label = JSON.stringify([backend, daemon, caller, place]);
          const reply = await ask(request, { ...env, ...caller });
          if (Object.keys({ ...daemon, ...caller }).length === 0) {
            assert.ok(reply.includes("from python"), label + reply);
            continue;
          }
          const { error } = JSON.parse(reply) as { error?: { code: number; message: string } };
          assert.equal(error?.code, -32000, label + reply);
          assert.ok(error.message.includes("AO_ALLOW_PYTHON"), label + reply);
          assert.ok(error.message.includes("action: "), label + reply);
        }
      const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) });
      child.kill();
      await closed;
    }
});

await test("a blocked request asks TypeScript again instead of the Python worker that answered it", async () => {
  const pool = new LanePool({
    maxWorkers: 2,
    timeoutMs: 5000,
    durable: false,
    backend: "ts",
    canUsePython: () => true,
    spawnWorker: (_durable, kind) => ({
      dead: false,
      busy: false,
      exited: new Promise<void>(() => {}),
      send: (frame) => {
        const open = !frame.includes("AO_ALLOW_PYTHON");
        return Promise.resolve(kind === "ts" && open ? '{"status":"defer"}' : `"${kind}"`);
      },
      kill: () => {},
    }),
  });
  const request = query("scope", "--unknown");
  const ask = (env: object) =>
    pool.dispatch(`${JSON.stringify({ env })}\t${JSON.stringify(request)}`, request);
  assert.equal(await ask({}), '"python"');
  assert.equal(await ask({ AO_ALLOW_PYTHON: "0" }), '"ts"');
  assert.equal(await ask({}), '"python"');
});
