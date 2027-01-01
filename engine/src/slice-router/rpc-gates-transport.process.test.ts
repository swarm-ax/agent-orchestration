import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { transportSend } from "../mcp/proxy.ts";
import { defaultRunner } from "../pipe/step-runner.ts";
import {
  fx,
  ledger,
  store,
  env,
  cli,
  gates,
  request,
  type Request,
  child,
  rpc,
  dispatchArgs,
  read,
} from "./rpc-gates-fixture.fixture.ts";

function pipe(req: Request, python = false) {
  return defaultRunner(
    [req.params.command, ...req.params.argv],
    python ? { ...env, PATH: fx.env.PATH, AO_ENGINE: "python" } : env,
    30000,
    python ? "python" : "ts",
  );
}
for (const [command, args] of Object.entries(gates)) {
  const req = request(command, args);
  const conflict = request(
    command,
    args.map((x) => (x === "beds" || x.endsWith("#15") ? "other" : x)),
  );
  for (const python of [false, true])
    void test(command + " RPC shares a receipt, Python first=" + String(python), async () => {
      const active = command === "dispatch-check" ? request(command, dispatchArgs()) : req;
      const first = child(active, python);
      assert.ok(
        first !== null && typeof first === "object" && "result" in first,
        JSON.stringify(first),
      );
      const path = join(store, readdirSync(store).find((x) => x.endsWith(".json")) ?? "");
      const saved = [read(path), read(ledger)];
      assert.deepEqual(child(active, !python), first);
      if (python) return;
      assert.deepEqual(await rpc(active), first);
      assert.deepEqual(await transportSend(30000, env)(active), first);
      assert.deepEqual(pipe(active), pipe(active, true));
      const rejected = child(conflict, true);
      assert.deepEqual(await rpc(conflict), rejected);
      assert.deepEqual(await transportSend(30000, env)(conflict), rejected);
      assert.deepEqual(child(conflict, false), rejected);
      assert.deepEqual(pipe(conflict), pipe(conflict, true));
      assert.deepEqual([read(path), read(ledger)], saved);
    });
  for (const transport of ["daemon", "MCP", "pipe", "--rpc"])
    void test(command + " first runs on " + transport + " and replays on Python", async () => {
      const active = command === "dispatch-check" ? request(command, dispatchArgs()) : req;
      let actual: unknown;
      if (transport === "pipe") {
        const { exitCode: status, stdout, stderr } = pipe(active);
        actual = { jsonrpc: "2.0", id: 1, result: { status, stdout, stderr } };
      } else if (transport === "--rpc") {
        const result = spawnSync(process.execPath, [cli, "--rpc"], {
          env,
          input: JSON.stringify(active),
          encoding: "utf8",
          timeout: PROCESS_HANG_TIMEOUT_MS,
        });
        assert.equal(result.status, 0, result.stderr);
        actual = JSON.parse(result.stdout) as unknown;
      } else
        actual = await (transport === "daemon" ? rpc(active) : transportSend(30000, env)(active));
      assert.ok(readdirSync(store).some((name) => name.endsWith(".json")));
      const before = read(ledger);
      assert.deepEqual(actual, child(active, true));
      assert.equal(read(ledger), before);
    });
}
for (const [command, args] of Object.entries(gates))
  void test(
    command + " SIGKILL at reservation leaves the key blocked on every transport",
    async () => {
      const req = request(command, command === "dispatch-check" ? dispatchArgs() : args);
      const before = read(ledger);
      const path = join(
        store,
        Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from("sample"))).toString("hex") +
          ".json",
      );
      const preload = new URL("../../tooling/tests/rpc-key-preload.ts", import.meta.url).href;
      const worker = spawn(process.execPath, ["--import", preload, cli, "--rpc-worker"], {
        env: { ...env, TEST_RECEIPT: path, TEST_PHASE: "before" },
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      const closed = once(worker, "close");
      worker.stdin.end("null\t" + JSON.stringify(req) + "\n");
      try {
        const paused = await Promise.race([once(worker.stdout, "data"), closed]);
        assert.equal(String(paused[0]), "paused\n");
      } finally {
        worker.kill("SIGKILL");
        await closed;
      }
      const saved = read(path);
      const oracle = child(req, true);
      assert.deepEqual(child(req, false), oracle);
      assert.deepEqual(await rpc(req), oracle);
      assert.deepEqual(await transportSend(30000, env)(req), oracle);
      assert.deepEqual(pipe(req), pipe(req, true));
      assert.equal(read(path), saved);
      assert.equal(read(ledger), before);
    },
  );
