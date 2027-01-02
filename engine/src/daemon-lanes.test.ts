import assert from "node:assert/strict";
import test from "node:test";

import { LanePool, classifyLane, parseDaemonLimits, shouldSplitLaneBatch } from "./daemon-lanes.ts";
import { interpreter } from "./daemon-path.ts";
import { canUsePython } from "./daemon-worker.ts";

type LaneWorker = ReturnType<NonNullable<ConstructorParameters<typeof LanePool>[0]["spawnWorker"]>>;

function fakeWorker(
  handler: (frame: string, index: number) => Promise<string>,
  index: number,
  ignoreSigterm = false,
): {
  worker: LaneWorker;
  kills: NodeJS.Signals[];
  frames: string[];
  markExited: () => void;
} {
  const kills: NodeJS.Signals[] = [];
  const frames: string[] = [];
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const worker: LaneWorker = {
    dead: false,
    busy: false,
    exited,
    send(frame: string) {
      frames.push(frame);
      return handler(frame, index);
    },
    kill(signal: NodeJS.Signals) {
      kills.push(signal);
      if (ignoreSigterm && signal === "SIGTERM") return;
      worker.dead = true;
      resolveExit();
    },
  };
  return { worker, kills, frames, markExited: resolveExit };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function rpcLine(request: Record<string, unknown>, rawJson = JSON.stringify(request)): string {
  return `null\t${rawJson}`;
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

await test("classifyLane routes fast queries, fast mutations, and slow-io commands and prefixes accurately", () => {
  for (const command of [
    "severity",
    "classify",
    "surface",
    "history",
    "plan-check",
    "backlog",
    "select",
  ]) {
    assert.equal(
      classifyLane({ jsonrpc: "2.0", id: 1, method: "query", params: { command } }),
      "query-fast",
      command,
    );
  }
  assert.equal(
    classifyLane({
      jsonrpc: "2.0",
      id: 1,
      method: "query",
      params: { command: "board", argv: ["--json"] },
    }),
    "query-fast",
  );
  for (const command of ["log", "item", "select", "decide", "pause", "resume"]) {
    assert.equal(
      classifyLane({ jsonrpc: "2.0", id: 1, method: "mutate", params: { command } }),
      "mutate-fast",
      command,
    );
  }
  assert.equal(
    classifyLane({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "review-round", argv: ["--ref", "PR-1", "--text-only"] },
    }),
    "mutate-fast",
  );
  for (const command of [
    "land-check",
    "probe",
    "retro-check",
    "worktrees",
    "prod-check",
    "tick",
    "correct-identity",
    "scope",
  ]) {
    assert.equal(
      classifyLane({ jsonrpc: "2.0", id: 1, method: "query", params: { command } }),
      "slow-io",
      command,
    );
  }
  assert.equal(
    classifyLane({ jsonrpc: "2.0", id: 1, method: "mutate", params: { command: "board" } }),
    "slow-io",
  );
  for (const argv of [
    ["--reconcile"],
    ["--recon"],
    ["--rec"],
    ["--forge-repo", "org/repo"],
    ["--forge-repo=org/repo"],
    ["--forge-r=org/repo"],
  ]) {
    assert.equal(
      classifyLane({ jsonrpc: "2.0", id: 1, method: "query", params: { command: "board", argv } }),
      "slow-io",
      argv.join(" "),
    );
  }
  for (const argv of [
    ["--ref", "PR-1", "--base", "abc"],
    ["--ref", "PR-1", "--bas=abc"],
    ["--ref", "PR-1", "--head=def"],
    ["--ref", "PR-1", "--hea=def"],
    ["--ref", "PR-1", "--delta-from", "abc"],
    ["--ref", "PR-1", "--de=abc"],
    ["--ref", "PR-1", "--rebase-from", "abc..def"],
    ["--ref", "PR-1", "--reb=abc..def"],
    ["--ref", "PR-1", "--merge-from", "abc..def"],
    ["--ref", "PR-1", "--me=abc..def"],
    ["--ref", "PR-1", "--forge-state", "state.json"],
    ["--ref", "PR-1", "--fo=state.json"],
    ["--ref", "PR-1", "--brief"],
    ["--ref", "PR-1", "--bri"],
  ]) {
    assert.equal(
      classifyLane({
        jsonrpc: "2.0",
        id: 1,
        method: "mutate",
        params: { command: "review-round", argv },
      }),
      "slow-io",
      argv.join(" "),
    );
  }
  assert.equal(
    classifyLane({
      jsonrpc: "2.0",
      id: 1,
      method: "query",
      params: { command: "board", argv: ["--re"] },
    }),
    "query-fast",
  );
  assert.equal(
    classifyLane({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "review-round", argv: ["--he=def"] },
    }),
    "mutate-fast",
  );
  assert.equal(
    classifyLane({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "review-round", argv: ["--h"] },
    }),
    "mutate-fast",
  );
  assert.equal(
    classifyLane({
      jsonrpc: "2.0",
      id: 1,
      method: "query",
      params: { command: "board", argv: ["--", "--recon"] },
    }),
    "query-fast",
  );
  assert.equal(
    classifyLane({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "review-round", argv: ["--", "--bas=abc"] },
    }),
    "mutate-fast",
  );
  assert.equal(classifyLane({ jsonrpc: "2.0", id: 1, method: "daemon.health" }), "query-fast");
  assert.equal(classifyLane(null), "query-fast");
  assert.equal(classifyLane([]), "query-fast");
});

await test("shouldSplitLaneBatch splits only batches containing slow-io items", () => {
  const fastQuery = { jsonrpc: "2.0", id: 1, method: "query", params: { command: "severity" } };
  const fastMutate = { jsonrpc: "2.0", id: 2, method: "mutate", params: { command: "log" } };
  const slow = { jsonrpc: "2.0", id: 3, method: "query", params: { command: "land-check" } };
  assert.equal(shouldSplitLaneBatch([fastQuery, fastMutate]), false);
  assert.equal(shouldSplitLaneBatch([fastQuery, slow]), true);
  assert.equal(shouldSplitLaneBatch([slow]), true);
});

await test("AO_LANE2_MAX_WORKERS and AO_LANE2_TIMEOUT_MS validation", () => {
  assert.equal(parseDaemonLimits({ idle: 60 }, undefined, undefined, {}).lane2MaxWorkers, 2);
  assert.equal(
    parseDaemonLimits({ idle: 60 }, undefined, undefined, { AO_LANE2_MAX_WORKERS: "1" })
      .lane2MaxWorkers,
    1,
  );
  assert.equal(
    parseDaemonLimits({ idle: 60 }, undefined, undefined, { AO_LANE2_MAX_WORKERS: "16" })
      .lane2MaxWorkers,
    16,
  );
  for (const bad of ["", "0", "-1", "17", "1.5", " 2", "+2", "NaN", "abc"]) {
    assert.throws(
      () => parseDaemonLimits({ idle: 60 }, undefined, undefined, { AO_LANE2_MAX_WORKERS: bad }),
      (error) =>
        error instanceof Error && error.message.includes("action: set AO_LANE2_MAX_WORKERS"),
      bad,
    );
  }
  assert.equal(parseDaemonLimits({ idle: 60 }, undefined, undefined, {}).lane2TimeoutMs, 30_000);
  assert.equal(
    parseDaemonLimits({ idle: 60 }, undefined, undefined, { AO_LANE2_TIMEOUT_MS: "1000" })
      .lane2TimeoutMs,
    1_000,
  );
  assert.equal(
    parseDaemonLimits({ idle: 60 }, undefined, undefined, { AO_LANE2_TIMEOUT_MS: "300000" })
      .lane2TimeoutMs,
    300_000,
  );
  for (const bad of ["", "0", "999", "300001", "-1000", "1000.5", " 1000", "abc"]) {
    assert.throws(
      () => parseDaemonLimits({ idle: 60 }, undefined, undefined, { AO_LANE2_TIMEOUT_MS: bad }),
      (error) =>
        error instanceof Error && error.message.includes("action: set AO_LANE2_TIMEOUT_MS"),
      bad,
    );
  }
  const limits = parseDaemonLimits({ idle: 60, port: 0 }, undefined, undefined, {});
  assert.equal(limits.idle, 60);
  assert.equal(limits.port, 0);
  assert.equal(limits.lane2MaxWorkers, 2);
  assert.equal(limits.lane2TimeoutMs, 30_000);
  assert.throws(() => new LanePool({ maxWorkers: 0, timeoutMs: 1000, durable: false }));
  assert.throws(() => new LanePool({ maxWorkers: 1, timeoutMs: 999, durable: false }));
  assert.throws(
    () => new LanePool({ maxWorkers: 1, timeoutMs: 1000, maxQueue: 0, durable: false }),
  );
});

await test("LanePool lazily spawns, reuses idle workers, scales to maxWorkers, and prefixes durable frames", async () => {
  const created: ReturnType<typeof fakeWorker>[] = [];
  const gates = [deferred<string>(), deferred<string>()];
  const pool = new LanePool({
    maxWorkers: 2,
    timeoutMs: 5000,
    durable: true,
    spawnWorker: () => {
      const idx = created.length;
      const fw = fakeWorker(
        () => gates[idx]?.promise ?? Promise.reject(new Error("missing gate")),
        idx,
      );
      created.push(fw);
      return fw.worker;
    },
  });
  assert.equal(pool.workerCount, 0);
  const req1 = { jsonrpc: "2.0", id: 1, method: "query", params: { command: "probe" } };
  const p1 = pool.dispatch(rpcLine(req1), req1);
  assert.equal(pool.workerCount, 1);
  assert.deepEqual(created[0]?.frames, ["1\t" + rpcLine(req1)]);

  const req2 = { jsonrpc: "2.0", id: 2, method: "query", params: { command: "probe" } };
  const p2 = pool.dispatch(rpcLine(req2), req2);
  assert.equal(pool.workerCount, 2);

  gates[0]?.resolve('{"jsonrpc":"2.0","id":1,"result":{"status":0,"stdout":"","stderr":""}}');
  gates[1]?.resolve('{"jsonrpc":"2.0","id":2,"result":{"status":0,"stdout":"","stderr":""}}');
  assert.ok((await p1).includes('"id":1'));
  assert.ok((await p2).includes('"id":2'));

  const req3 = { jsonrpc: "2.0", id: 3, method: "query", params: { command: "probe" } };
  gates[0] = deferred<string>();
  const p3 = pool.dispatch(rpcLine(req3), req3);
  assert.equal(pool.workerCount, 2);
  gates[0].resolve('{"jsonrpc":"2.0","id":3,"result":{"status":0,"stdout":"","stderr":""}}');
  assert.ok((await p3).includes('"id":3'));
  await pool.close();
  assert.equal(pool.workerCount, 0);
});

await test("LanePool timeout sends SIGTERM, escalates to SIGKILL after 250ms, and enforces maxWorkers while retiring", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const created: ReturnType<typeof fakeWorker>[] = [];
  const pool = new LanePool({
    maxWorkers: 1,
    maxQueue: 2,
    timeoutMs: 1000,
    durable: false,
    spawnWorker: () => {
      const idx = created.length;
      const fw = fakeWorker(
        async () => {
          if (idx === 0) return deferred<string>().promise;
          return '{"jsonrpc":"2.0","id":9,"result":{"status":0,"stdout":"ok","stderr":""}}';
        },
        idx,
        idx === 0,
      );
      created.push(fw);
      return fw.worker;
    },
  });
  const hugeRaw =
    '{"jsonrpc":"2.0","id":90071992547409931234,"method":"mutate","params":{"command":"board","argv":["--recon"]}}';
  const hugeReq = JSON.parse(hugeRaw) as Record<string, unknown>;
  const timedOutPromise = pool.dispatch(`null\t${hugeRaw}`, hugeReq);

  t.mock.timers.tick(500);
  const queuedReq = { jsonrpc: "2.0", id: 9, method: "mutate", params: { command: "board" } };
  const queuedPromise = pool.dispatch(rpcLine(queuedReq), queuedReq);

  t.mock.timers.tick(500);
  const reply = await timedOutPromise;
  assert.equal(
    reply,
    '{"jsonrpc":"2.0","id":90071992547409931234,"error":{"code":-32000,"message":"Lane 2 request timed out"}}',
  );
  assert.deepEqual(created[0]?.kills, ["SIGTERM"]);
  assert.equal(pool.workerCount, 1);
  assert.equal(created.length, 1);

  t.mock.timers.tick(249);
  await flushMicrotasks();
  assert.equal(created.length, 1);
  assert.equal(pool.workerCount, 1);

  t.mock.timers.tick(1);
  await flushMicrotasks();
  assert.deepEqual(created[0].kills, ["SIGTERM", "SIGKILL"]);
  assert.equal(created.length, 2);
  const okReply = await queuedPromise;
  assert.ok(okReply.includes('"stdout":"ok"'));
  assert.equal(pool.workerCount, 1);
  await pool.close();
  assert.equal(pool.workerCount, 0);
});

await test("LanePool rejects malformed ids even under saturation and handles notifications, abort, crash, and close", async () => {
  const gate = deferred<string>();
  const created: ReturnType<typeof fakeWorker>[] = [];
  const pool = new LanePool({
    maxWorkers: 1,
    maxQueue: 1,
    timeoutMs: 5000,
    durable: false,
    spawnWorker: () => {
      const idx = created.length;
      const fw = fakeWorker(async () => {
        if (idx === 0) return gate.promise;
        if (idx === 1) throw new Error("boom");
        return '{"jsonrpc":"2.0","id":7,"result":{"status":0,"stdout":"recovered","stderr":""}}';
      }, idx);
      created.push(fw);
      return fw.worker;
    },
  });
  const preAborted = new AbortController();
  preAborted.abort();
  const req0 = { jsonrpc: "2.0", id: 0, method: "query", params: { command: "probe" } };
  assert.ok(
    (await pool.dispatch(rpcLine(req0), req0, preAborted.signal)).includes("Request cancelled"),
  );
  assert.equal(pool.workerCount, 0);

  const req1 = { jsonrpc: "2.0", id: 1, method: "query", params: { command: "probe" } };
  const req2 = { jsonrpc: "2.0", id: 2, method: "query", params: { command: "probe" } };
  const req3 = { jsonrpc: "2.0", id: 3, method: "query", params: { command: "probe" } };
  const badReq = {
    jsonrpc: "2.0",
    id: true,
    method: "mutate",
    params: { command: "board", argv: ["--reconcile"] },
  };
  const noteReq = { jsonrpc: "2.0", method: "query", params: { command: "probe" } };
  const abort1 = new AbortController();
  const p1 = pool.dispatch(rpcLine(req1), req1, abort1.signal);
  const p2 = pool.dispatch(rpcLine(req2), req2);
  assert.equal(pool.queuedCount, 1);
  assert.equal(
    await pool.dispatch(rpcLine(badReq), badReq),
    '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request"}}',
  );
  assert.equal(await pool.dispatch(rpcLine(noteReq), noteReq), "");
  assert.ok(
    (await pool.dispatch(rpcLine(req3), req3)).includes('"code":-32000,"message":"Server busy"'),
  );

  abort1.abort();
  assert.ok((await p1).includes("Request cancelled"));
  assert.ok((await p2).includes("Lane 2 worker exited"));

  const req7 = { jsonrpc: "2.0", id: 7, method: "query", params: { command: "probe" } };
  assert.ok((await pool.dispatch(rpcLine(req7), req7)).includes("recovered"));

  const req8 = { jsonrpc: "2.0", id: 8, method: "query", params: { command: "probe" } };
  const closedP = pool.dispatch(rpcLine(req8), req8);
  await pool.close();
  const closedReply = await closedP;
  assert.ok(
    closedReply.includes('"stdout":"recovered"') || closedReply.includes("Server shutting down"),
    closedReply,
  );
  assert.ok((await pool.dispatch(rpcLine(req8), req8)).includes("Server shutting down"));
});

await test("LanePool evicts an idle worker that exits externally when maxWorkers is 1", async () => {
  const created: ReturnType<typeof fakeWorker>[] = [];
  const pool = new LanePool({
    maxWorkers: 1,
    timeoutMs: 5000,
    durable: false,
    spawnWorker: () => {
      const idx = created.length;
      const fw = fakeWorker(
        () =>
          Promise.resolve(
            `{"jsonrpc":"2.0","id":${idx + 1},"result":{"status":0,"stdout":"w${idx}","stderr":""}}`,
          ),
        idx,
      );
      created.push(fw);
      return fw.worker;
    },
  });
  const req1 = { jsonrpc: "2.0", id: 1, method: "mutate", params: { command: "board" } };
  assert.ok((await pool.dispatch(rpcLine(req1), req1)).includes('"stdout":"w0"'));
  assert.equal(pool.workerCount, 1);

  created[0]?.markExited();
  await flushMicrotasks();
  assert.equal(pool.workerCount, 0);

  const req2 = { jsonrpc: "2.0", id: 2, method: "mutate", params: { command: "board" } };
  assert.ok((await pool.dispatch(rpcLine(req2), req2)).includes('"stdout":"w1"'));
  assert.equal(created.length, 2);
  assert.equal(pool.workerCount, 1);
  await pool.close();
});

await test("F7: LanePool reuses TS and Python fallback workers in the same context without cross-context reuse", async () => {
  const spawns: { durable: boolean; kind: string; key: string }[] = [];
  const created: (ReturnType<typeof fakeWorker> & { kind: string; key: string })[] = [];
  const pool = new LanePool({
    maxWorkers: 2,
    timeoutMs: 5000,
    durable: false,
    backend: "ts",
    canUsePython: () => true,
    spawnWorker: (durable, kind, key) => {
      spawns.push({ durable, kind, key });
      const idx = created.length;
      const fw = fakeWorker((frame) => {
        if (kind === "ts") return Promise.resolve('{"status":"defer"}');
        const req = JSON.parse(frame.slice(frame.indexOf("\t") + 1)) as { id: number };
        return Promise.resolve(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { status: 0, stdout: `${kind}:${idx}:${key}`, stderr: "" },
          }),
        );
      }, idx);
      const entry = { ...fw, kind, key };
      created.push(entry);
      return fw.worker;
    },
  });

  for (const id of [1, 2, 3]) {
    const req = { jsonrpc: "2.0", id, method: "query", params: { command: "probe" } };
    const reply = await pool.dispatch(rpcLine(req), req, undefined, { key: "ctx-a" });
    assert.ok(reply.includes('"stdout":"python:1:ctx-a"'), reply);
  }
  assert.deepEqual(spawns, [
    { durable: false, kind: "ts", key: "ctx-a" },
    { durable: false, kind: "python", key: "ctx-a" },
  ]);
  assert.deepEqual(created[0]?.kills, []);
  assert.deepEqual(created[1]?.kills, []);

  // An incompatible context must never reuse the ctx-a Python worker.
  const reqOther = { jsonrpc: "2.0", id: 4, method: "query", params: { command: "probe" } };
  const otherReply = await pool.dispatch(rpcLine(reqOther), reqOther, undefined, {
    python: true,
    key: "ctx-b",
  });
  assert.ok(otherReply.includes('"stdout":"python:2:ctx-b"'), otherReply);
  assert.equal(spawns.length, 3);
  assert.equal(pool.workerCount, 2);

  await pool.close();
  assert.equal(pool.workerCount, 0);
});

await test("R3/F7: LanePool with maxWorkers=1 reuses the eligible Python worker across three sequential probe deferrals", async () => {
  const spawns: { kind: string; key: string }[] = [];
  const pool = new LanePool({
    maxWorkers: 1,
    timeoutMs: 5000,
    durable: false,
    backend: "ts",
    canUsePython: () => true,
    spawnWorker: (_durable, kind, key) => {
      const idx = spawns.length;
      spawns.push({ kind, key });
      return fakeWorker((frame) => {
        const req = JSON.parse(frame.slice(frame.indexOf("\t") + 1)) as {
          id: number;
          params?: { argv?: string[] };
        };
        if (kind === "ts") {
          if (req.params?.argv?.includes("--help") === true)
            return Promise.resolve(
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: { status: 0, stdout: "ts-help", stderr: "" },
              }),
            );
          return Promise.resolve('{"status":"defer"}');
        }
        return Promise.resolve(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { status: 0, stdout: `py:${idx}:${key}`, stderr: "" },
          }),
        );
      }, idx).worker;
    },
  });

  for (const id of [1, 2, 3]) {
    const req = {
      jsonrpc: "2.0",
      id,
      method: "mutate",
      params: { command: "probe", argv: [`--idempotency-key=k-${id}`] },
    };
    const reply = await pool.dispatch(rpcLine(req), req, undefined, { key: "ctx-a" });
    assert.ok(reply.includes('"stdout":"py:1:ctx-a"'), reply);
    assert.ok(pool.workerCount <= 1);
  }
  assert.deepEqual(spawns, [
    { kind: "ts", key: "ctx-a" },
    { kind: "python", key: "ctx-a" },
  ]);

  // Distinct flag shape (--help) still tries TS rather than blindly skipping to Python.
  const helpReq = {
    jsonrpc: "2.0",
    id: 4,
    method: "query",
    params: { command: "probe", argv: ["--help"] },
  };
  const helpReply = await pool.dispatch(rpcLine(helpReq), helpReq, undefined, { key: "ctx-a" });
  assert.ok(helpReply.includes('"stdout":"ts-help"'), helpReply);
  assert.equal(pool.workerCount, 1);

  await pool.close();
});

await test("F3/F7: LanePool blocks Python fallback when unavailable or identity-mismatched and keeps TS crashes terminal", async () => {
  const spawns: string[] = [];
  const pool = new LanePool({
    maxWorkers: 2,
    timeoutMs: 5000,
    durable: false,
    backend: "ts",
    canUsePython: () => false,
    spawnWorker: (_durable, kind) => {
      spawns.push(kind);
      return fakeWorker(() => Promise.resolve('{"status":"defer"}'), spawns.length).worker;
    },
  });
  const req1 = { jsonrpc: "2.0", id: 1, method: "query", params: { command: "probe" } };
  const unavailable = await pool.dispatch(rpcLine(req1), req1);
  assert.ok(unavailable.includes("-32000") && unavailable.includes("Python"), unavailable);
  assert.deepEqual(spawns, ["ts"]);
  await pool.close();

  const skewSpawns: string[] = [];
  const skewPool = new LanePool({
    maxWorkers: 2,
    timeoutMs: 5000,
    durable: false,
    backend: "ts",
    canUsePython: () => true,
    spawnWorker: (_durable, kind) => {
      skewSpawns.push(kind);
      return fakeWorker(() => {
        if (skewSpawns.length === 2) return Promise.reject(new Error("worker crashed"));
        return Promise.resolve('{"status":"defer"}');
      }, skewSpawns.length).worker;
    },
  });
  const req2 = { jsonrpc: "2.0", id: 2, method: "query", params: { command: "probe" } };
  const skewReply = await skewPool.dispatch(rpcLine(req2), req2, undefined, {
    guard: () => '{"jsonrpc":"2.0","id":2,"error":{"code":-32001,"message":"VERSION_SKEW"}}',
  });
  assert.ok(skewReply.includes("VERSION_SKEW"), skewReply);
  assert.deepEqual(skewSpawns, ["ts"]);

  const req3 = { jsonrpc: "2.0", id: 3, method: "query", params: { command: "probe" } };
  const crashPool = new LanePool({
    maxWorkers: 1,
    timeoutMs: 5000,
    durable: false,
    backend: "ts",
    canUsePython: () => true,
    spawnWorker: (_durable, kind) => {
      return fakeWorker(() => {
        if (kind === "ts") return Promise.reject(new Error("partial crash"));
        return Promise.resolve(
          '{"jsonrpc":"2.0","id":3,"result":{"status":0,"stdout":"wrong","stderr":""}}',
        );
      }, 0).worker;
    },
  });
  const crashReply = await crashPool.dispatch(rpcLine(req3), req3);
  assert.ok(crashReply.includes("Lane 2 worker exited"), crashReply);
  await skewPool.close();
  await crashPool.close();
});

await test("R1-F1: deferred signature cache evicts oldest past 64 so cap-1 probes still reuse Python and stay isolated", async () => {
  let pySpawns = 0;
  let tsSpawns = 0;
  const pool = new LanePool({
    maxWorkers: 1,
    timeoutMs: 5000,
    durable: false,
    backend: "ts",
    canUsePython: () => true,
    spawnWorker: (_durable, kind, key) => {
      const id = kind === "python" ? ++pySpawns : ++tsSpawns;
      return fakeWorker((frame) => {
        const req = JSON.parse(frame.slice(frame.indexOf("\t") + 1)) as { id: number };
        if (kind === "ts") return Promise.resolve('{"status":"defer"}');
        return Promise.resolve(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { status: 0, stdout: `py:${id}:${key}`, stderr: "" },
          }),
        );
      }, id).worker;
    },
  });

  // Prepopulate 64 distinct deferred signatures to fill the cache.
  for (let i = 0; i < 64; i++) {
    const req = {
      jsonrpc: "2.0",
      id: 100 + i,
      method: "mutate",
      params: { command: "probe", argv: [`--flag-${i}`] },
    };
    const reply = await pool.dispatch(rpcLine(req), req, undefined, { key: "ctx-a" });
    assert.ok(reply.includes(":ctx-a"), reply);
  }
  const pyBeforeProbes = pySpawns;

  // Run three consecutive same-context probe deferrals at worker cap 1: must reuse one Python worker.
  const seen = new Set<string>();
  for (const id of [1, 2, 3]) {
    const req = {
      jsonrpc: "2.0",
      id,
      method: "mutate",
      params: { command: "probe", argv: [`--idempotency-key=k-${id}`] },
    };
    const reply = await pool.dispatch(rpcLine(req), req, undefined, { key: "ctx-a" });
    const out = (JSON.parse(reply) as { result?: { stdout?: string } }).result?.stdout ?? "";
    seen.add(out);
    assert.ok(pool.workerCount <= 1);
  }
  assert.equal(seen.size, 1, `expected single reused Python worker, saw ${[...seen].join(",")}`);
  assert.equal(pySpawns - pyBeforeProbes, 1);

  // Confirm oldest evicted signature (--flag-0) no longer hits the cache (forces TS attempt)
  // and incompatible context ctx-b never reuses ctx-a's Python worker.
  const tsBeforeOldest = tsSpawns;
  const oldestReq = {
    jsonrpc: "2.0",
    id: 200,
    method: "mutate",
    params: { command: "probe", argv: ["--flag-0"] },
  };
  await pool.dispatch(rpcLine(oldestReq), oldestReq, undefined, { key: "ctx-a" });
  assert.equal(tsSpawns, tsBeforeOldest + 1, "expected oldest signature to have been evicted");

  const pyBeforeOther = pySpawns;
  const otherReq = {
    jsonrpc: "2.0",
    id: 201,
    method: "mutate",
    params: { command: "probe", argv: ["--idempotency-key=k-other"] },
  };
  const otherReply = await pool.dispatch(rpcLine(otherReq), otherReq, undefined, { key: "ctx-b" });
  assert.ok(otherReply.includes(":ctx-b"), otherReply);
  assert.equal(pySpawns, pyBeforeOther + 1);

  await pool.close();
  assert.equal(pool.workerCount, 0);
});

await test("R1-F2: onSpawnPython ENOSPC during deferred drain fails promptly with no unhandledRejection or leaked capacity", async (t) => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));

  let failOnce = true;
  let tsCalls = 0;
  let pySpawns = 0;
  const pool = new LanePool({
    maxWorkers: 2,
    timeoutMs: 5000,
    durable: false,
    backend: "ts",
    canUsePython: () => true,
    onSpawnPython: () => {
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC", syscall: "watch" });
      }
    },
    spawnWorker: (_durable, kind) => {
      if (kind === "python") pySpawns++;
      return fakeWorker((frame) => {
        const req = JSON.parse(frame.slice(frame.indexOf("\t") + 1)) as {
          id: number;
          params?: { argv?: string[] };
        };
        if (kind === "ts") {
          tsCalls++;
          if (req.params?.argv?.includes("--help") === true)
            return Promise.resolve(
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                result: { status: 0, stdout: "ts-ok", stderr: "" },
              }),
            );
          return Promise.resolve('{"status":"defer"}');
        }
        return Promise.resolve(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { status: 0, stdout: "py-ok", stderr: "" },
          }),
        );
      }, 0).worker;
    },
  });

  const req1 = {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "probe", argv: ["--idempotency-key=k-enospc"] },
  };
  const failReply = await pool.dispatch(rpcLine(req1), req1, undefined, { key: "ctx-a" });
  assert.ok(failReply.includes("-32000") && failReply.includes("Lane 2 worker exited"), failReply);
  assert.equal(tsCalls, 1, "failed mutation must not retry");
  assert.equal(pySpawns, 0, "no Python worker should spawn when onSpawnPython throws");
  assert.equal(pool.workerCount, 1);

  // Subsequent eligible TS call and deferred call (once ENOSPC clears) both proceed without leaked capacity.
  const reqHelp = {
    jsonrpc: "2.0",
    id: 2,
    method: "query",
    params: { command: "probe", argv: ["--help"] },
  };
  assert.ok(
    (await pool.dispatch(rpcLine(reqHelp), reqHelp, undefined, { key: "ctx-a" })).includes("ts-ok"),
  );

  const req3 = {
    jsonrpc: "2.0",
    id: 3,
    method: "mutate",
    params: { command: "probe", argv: ["--idempotency-key=k-after"] },
  };
  assert.ok(
    (await pool.dispatch(rpcLine(req3), req3, undefined, { key: "ctx-a" })).includes("py-ok"),
  );
  assert.equal(pySpawns, 1);
  assert.equal(pool.workerCount, 2);

  await pool.close();
  assert.equal(pool.workerCount, 0);
  await flushMicrotasks();
  assert.deepEqual(rejections, []);
});

await test("a call without Python tries TypeScript again, and each barrier has its own worker", async () => {
  const spawned: string[] = [];
  const pool = new LanePool({
    maxWorkers: 3,
    timeoutMs: 1000,
    durable: false,
    backend: "ts",
    spawnWorker: (durable, kind) => {
      spawned.push(`${kind}:${durable}`);
      return fakeWorker(
        (frame) =>
          Promise.resolve(kind === "ts" && spawned.length < 2 ? '{"status":"defer"}' : frame),
        0,
      ).worker;
    },
  });
  const request = { jsonrpc: "2.0", id: 1, method: "mutate", params: { command: "probe" } };
  const line = rpcLine(request);
  assert.equal(await pool.dispatch(line, request), line);
  assert.deepEqual(spawned, ["ts:false", "python:false"]);
  // The pool remembers the deferral and an idle Python worker waits, but this caller refuses it.
  assert.equal(await pool.dispatch(line, request, undefined, { noPython: "refused" }), line);
  assert.deepEqual(spawned, ["ts:false", "python:false"]);
  const python = { python: true, durable: true };
  assert.equal(await pool.dispatch(line, request, undefined, python), "1\t" + line);
  assert.equal(await pool.dispatch(line, request, undefined, { python: true }), line);
  assert.deepEqual(spawned, ["ts:false", "python:false", "python:true"]);
  await pool.close();
});

await test("canUsePython enforces AO_ALLOW_PYTHON=0 even with a valid recorded interpreter", () => {
  const found = interpreter();
  assert.ok(found !== undefined, "expected python3 on PATH for interpreter check");
  assert.equal(canUsePython(found, "ts", {}), true);
  assert.equal(canUsePython(found, "ts", { AO_ALLOW_PYTHON: "0" }), false);
  assert.equal(canUsePython(undefined, "python", {}), true);
  assert.equal(canUsePython(undefined, "python", { AO_ALLOW_PYTHON: "0" }), false);
  assert.equal(canUsePython(undefined, "ts", {}), false);
  // The path still holds an interpreter, but no longer the one that the daemon recorded.
  assert.equal(canUsePython({ ...found, id: found.id + "-replaced" }, "ts", {}), false);
});
