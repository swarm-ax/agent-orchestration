import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS, client, isolate } from "../tooling/daemon-fixture.ts";
import { boot } from "./index-store/boot.ts";
import { build } from "./index-store/generation.ts";

async function udsCall(
  copy: Awaited<ReturnType<typeof client>>,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const socket = createConnection(copy.socketPath());
  try {
    socket.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        method: "daemon.hello",
        engine_version: copy.engineVersion,
        engine_id: copy.engineId,
        scripts_id: copy.scriptsId,
        engine_root: copy.engineRoot,
      }) +
        "\n" +
        JSON.stringify(request) +
        "\n",
    );
    const chunks: string[] = [];
    const lines: string[] = [];
    await new Promise<void>((resolve, reject) => {
      socket.on("data", (buf) => {
        chunks.push(buf.toString("utf8"));
        const combined = chunks.join("");
        const parts = combined.split("\n");
        while (parts.length > 1) lines.push(parts.shift() ?? "");
        chunks.length = 0;
        chunks.push(parts[0] ?? "");
        if (lines.length >= 2) resolve();
      });
      socket.on("error", reject);
      socket.on("close", () => reject(new Error("socket closed early")));
    });
    const hello = JSON.parse(lines[0] ?? "{}") as { id?: unknown };
    assert.equal(hello.id, 0);
    return JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
  } finally {
    socket.destroy();
  }
}

await test("daemon serves persistent ledger RPC routes and cleans up on SIGTERM", async (t) => {
  const { dir, start } = isolate(t);
  const copy = await client(dir);
  const ledger = join(dir, "ledger.jsonl");
  const cacheHome = join(dir, "cache");
  const gen = "b".repeat(32);
  const hash = createHash("sha256").update(ledger).digest("hex");
  const cacheDir = join(cacheHome, "agent-orchestration", "ledger", hash, "v1");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  for (const part of [
    cacheHome,
    join(cacheHome, "agent-orchestration"),
    join(cacheHome, "agent-orchestration", "ledger"),
    join(cacheHome, "agent-orchestration", "ledger", hash),
    cacheDir,
  ])
    chmodSync(part, 0o700);
  writeFileSync(
    ledger,
    '{"event":"select","ref":"feat-1","idempotency_key":"id-1"}\n' +
      '{"event":"usage","run_key":"usage-1"}\n',
  );
  const s = lstatSync(ledger, { bigint: true });
  const dbPath = join(cacheDir, `${gen}.sqlite`);
  const hostBoot = boot();
  assert.ok(hostBoot !== null);
  build(
    {
      ledger,
      path: dbPath,
      generation: gen,
      boot: hostBoot,
      limit: { timeout: 5000, min: 50, max: 500, end: performance.now() + 5000 },
      phase: () => {},
    },
    [
      {
        suffix: "",
        dev: String(s.dev),
        ino: String(s.ino),
        size: Number(s.size),
        stamp: `${s.mtimeNs}:${s.ctimeNs}`,
      },
    ],
  );
  chmodSync(dbPath, 0o600);
  writeFileSync(
    join(cacheDir, "current"),
    JSON.stringify({ schema: 1, generation: gen, boot: hostBoot }),
    { mode: 0o600 },
  );

  process.env.XDG_CACHE_HOME = cacheHome;
  delete process.env.AO_LEDGER_INDEX;
  const child = start("60");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });

  const refReply = await udsCall(copy, {
    jsonrpc: "2.0",
    id: 11,
    method: "daemon.ledger.ref",
    params: { ledger, key: "feat-1", cache_dir: cacheDir },
  });
  const refResult = refReply.result as {
    status: string;
    scanned: number;
    rows: { position: number }[];
  };
  assert.equal(refResult.status, "ok");
  assert.equal(refResult.scanned, 0);
  assert.deepEqual(
    refResult.rows.map((r) => r.position),
    [0],
  );
  assert.equal(existsSync(dbPath + "-wal"), false);
  assert.equal(existsSync(dbPath + "-shm"), false);

  const usageReply = await udsCall(copy, {
    jsonrpc: "2.0",
    id: 12,
    method: "daemon.ledger.usage",
    params: { ledger, keys: ["usage-1", "absent"], identities: ["id-1"], cache_dir: cacheDir },
  });
  const usageResult = usageReply.result as {
    status: string;
    recorded: string[];
    identities: string[];
  };
  assert.equal(usageResult.status, "ok");
  assert.deepEqual(usageResult.recorded, ["usage-1"]);
  assert.deepEqual(usageResult.identities, ["id-1"]);

  const closeReply = await udsCall(copy, {
    jsonrpc: "2.0",
    id: 13,
    method: "daemon.ledger.close",
  });
  assert.deepEqual(closeReply.result, { ok: true, closed: 1 });
  const closed = once(child, "close", { signal: AbortSignal.timeout(10_000) }); // timeout-contract: tear down a live daemon on SIGTERM before idle exit
  child.kill("SIGTERM");
  await closed;
  assert.equal(child.exitCode, 0, child.errors);
});

await test("daemon returns disabled when started with AO_LEDGER_INDEX=0", async (t) => {
  const { dir, start } = isolate(t);
  const copy = await client(dir);
  process.env.AO_LEDGER_INDEX = "0";
  const child = start("60");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(PROCESS_HANG_TIMEOUT_MS) });
  const reply = await udsCall(copy, {
    jsonrpc: "2.0",
    id: 14,
    method: "daemon.ledger.ref",
    params: { ledger: join(dir, "missing.jsonl"), key: "a" },
  });
  assert.deepEqual(reply.result, { status: "disabled", reason: "disabled" });
});
