import assert from "node:assert/strict";
import test from "node:test";

import { LanePool, classifyLane, parseDaemonLimits, shouldSplitLaneBatch } from "./daemon-lanes.ts";

type LaneWorker = ReturnType<NonNullable<ConstructorParameters<typeof LanePool>[0]["spawnWorker"]>>;

function fakeWorker(
  handler: (frame: string, index: number) => Promise<string>,
  index: number,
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

await test("classifyLane routes fast queries, fast mutations, and slow-io commands accurately", () => {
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
  ]) {
    assert.equal(
      classifyLane({ jsonrpc: "2.0", id: 1, method: "query", params: { command } }),
      "slow-io",
      command,
    );
  }
  for (const argv of [["--reconcile"], ["--forge-repo", "org/repo"], ["--forge-repo=org/repo"]]) {
    assert.equal(
      classifyLane({ jsonrpc: "2.0", id: 1, method: "query", params: { command: "board", argv } }),
      "slow-io",
      argv.join(" "),
    );
  }
  for (const argv of [
    ["--ref", "PR-1", "--base", "abc"],
    ["--ref", "PR-1", "--head=def"],
    ["--ref", "PR-1", "--delta-from", "abc"],
    ["--ref", "PR-1", "--rebase-from", "abc..def"],
    ["--ref", "PR-1", "--merge-from", "abc..def"],
    ["--ref", "PR-1", "--forge-state", "state.json"],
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
      params: { command: "board", argv: ["--", "--reconcile"] },
    }),
    "query-fast",
  );
  assert.equal(
    classifyLane({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "review-round", argv: ["--", "--base"] },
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

await test("LanePool timeout kills worker, preserves raw huge id, and respawns cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const created: ReturnType<typeof fakeWorker>[] = [];
  const pool = new LanePool({
    maxWorkers: 1,
    maxQueue: 1,
    timeoutMs: 1000,
    durable: false,
    spawnWorker: () => {
      const idx = created.length;
      const fw = fakeWorker(async () => {
        if (idx === 0) return deferred<string>().promise;
        return '{"jsonrpc":"2.0","id":9,"result":{"status":0,"stdout":"ok","stderr":""}}';
      }, idx);
      created.push(fw);
      return fw.worker;
    },
  });
  const hugeRaw =
    '{"jsonrpc":"2.0","id":90071992547409931234,"method":"query","params":{"command":"probe"}}';
  const hugeReq = JSON.parse(hugeRaw) as Record<string, unknown>;
  const timedOutPromise = pool.dispatch(`null\t${hugeRaw}`, hugeReq);
  const queuedNoteReq = { jsonrpc: "2.0", method: "query", params: { command: "probe" } };
  const queuedNotePromise = pool.dispatch(rpcLine(queuedNoteReq), queuedNoteReq);
  const busyNote = await pool.dispatch(rpcLine(queuedNoteReq), queuedNoteReq);
  assert.equal(busyNote, "");
  t.mock.timers.tick(1000);
  const reply = await timedOutPromise;
  assert.equal(await queuedNotePromise, "");
  assert.equal(
    reply,
    '{"jsonrpc":"2.0","id":90071992547409931234,"error":{"code":-32000,"message":"Lane 2 request timed out"}}',
  );
  assert.deepEqual(created[0]?.kills, ["SIGKILL"]);
  assert.deepEqual(created[1]?.kills, ["SIGKILL"]);
  assert.equal(pool.workerCount, 0);

  const okReq = { jsonrpc: "2.0", id: 9, method: "query", params: { command: "probe" } };
  const okReply = await pool.dispatch(rpcLine(okReq), okReq);
  assert.ok(okReply.includes('"stdout":"ok"'));
  assert.equal(pool.workerCount, 1);
  assert.equal(created.length, 3);
  await pool.close();
});

await test("LanePool enforces backpressure, cancellation, worker crash recovery, and clean close", async () => {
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
  const abort1 = new AbortController();
  const p1 = pool.dispatch(rpcLine(req1), req1, abort1.signal);
  const p2 = pool.dispatch(rpcLine(req2), req2);
  assert.equal(pool.queuedCount, 1);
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
