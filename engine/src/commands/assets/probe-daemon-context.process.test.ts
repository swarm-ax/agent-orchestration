import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import test from "node:test";

import { client, isolate } from "../../../tooling/daemon-fixture.ts";
import { lines } from "../../daemon-frames.ts";

const NOW = "2026-12-31T10:00:00+00:00";
const poolAssets = (id: string, codexHome: string) =>
  `version: 1\nproviders:\n  - id: ${id}\n    probe: {kind: codex, codex_home: ${codexHome}}\n`;

type Runtime = {
  pid: number;
  engine_version: string;
  uds_path: string;
  http_url: string;
  token: string;
};

async function startDaemon(
  t: test.TestContext,
  setup: (dir: string) => { daemonCwd: string; otherCwd: string },
) {
  const { dir, cli, start } = isolate(t);
  const dirs = setup(dir);
  const previousCwd = process.cwd();
  const previousMask = process.umask(0o077);
  t.after(() => {
    process.chdir(previousCwd);
    process.umask(previousMask);
  });
  process.env.AO_OFFLINE = "1";
  process.env.AO_HOST_ID = "fixture";
  process.env.AO_LEDGER_CACHE = "0";
  process.env.TZ = "UTC";
  process.chdir(dirs.daemonCwd);
  const child = start("60", "0");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(15_000) });
  const meta = await client(dir);
  const runtime = JSON.parse(readFileSync(meta.runtimePath(meta.socketPath()), "utf8")) as Runtime;
  assert.equal(runtime.pid, child.pid);
  return { dir, cli, runtime, meta, ...dirs };
}

function postJsonRpc(runtime: Runtime, payload: unknown) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = httpRequest(
      runtime.http_url,
      {
        method: "POST",
        path: "/mcp",
        agent: false,
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: "Bearer " + runtime.token,
          "X-Orch-Client-Version": runtime.engine_version,
        },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (chunk: string) => {
          body += chunk;
        });
        res.once("end", () => resolve({ status: res.statusCode, body }));
        res.once("error", reject);
      },
    );
    req.once("error", reject);
    req.end(JSON.stringify(payload));
  });
}

async function sendUds(udsPath: string, frames: unknown[]) {
  const socket = createConnection(udsPath);
  await once(socket, "connect");
  const replies: unknown[] = [];
  const reading = (async () => {
    for await (const line of lines(socket)) {
      replies.push(JSON.parse(line));
      if (replies.length === frames.length) break;
    }
  })();
  for (const frame of frames) socket.write(JSON.stringify(frame) + "\n");
  await reading;
  socket.end();
  return replies;
}

function probeCall(
  id: string,
  argv: string[],
  options: { cwd?: string; harness?: string | null } = {},
) {
  const params: Record<string, unknown> = { command: "probe", argv: [...argv, "--now", NOW] };
  if (options.harness !== undefined) params.harness = options.harness;
  return {
    jsonrpc: "2.0",
    id,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    method: "mutate",
    params,
  };
}

function setupWorkDirs(root: string) {
  const daemonDir = `${root}/daemon-work`;
  const otherDir = `${root}/other-work`;
  mkdirSync(daemonDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  writeFileSync(`${root}/assets.yaml`, poolAssets("from-daemon-env", "~/absent-env"), {
    mode: 0o600,
  });
  writeFileSync(`${daemonDir}/local.yaml`, poolAssets("from-daemon-cwd", "~/absent-local"), {
    mode: 0o600,
  });
  writeFileSync(`${otherDir}/other.yaml`, poolAssets("from-other-cwd", "~/absent-other"), {
    mode: 0o600,
  });
  return { daemonCwd: daemonDir, otherCwd: otherDir };
}

await test("HTTP JSON-RPC probe with omitted context uses the daemon cwd, env and umask (row 5)", async (t) => {
  const { runtime, daemonCwd, otherCwd } = await startDaemon(t, setupWorkDirs);

  // Without cwd and without --assets: resolves default assets from daemon's env natively in TS.
  const noCwdNoAssets = await postJsonRpc(runtime, probeCall("http-1", [], { harness: "t3" }));
  assert.equal(noCwdNoAssets.status, 200, noCwdNoAssets.body);
  const r1 = JSON.parse(noCwdNoAssets.body) as { result?: { status: number; stdout: string } };
  assert.equal(r1.result?.status, 0, noCwdNoAssets.body);
  assert.ok(r1.result.stdout.includes("from-daemon-env"), noCwdNoAssets.body);

  // Without cwd, with relative --assets: resolves against daemon's cwd, applies daemon's umask (0o077).
  const noCwdWithAssets = await postJsonRpc(
    runtime,
    probeCall("http-2", ["--assets", "created.yaml", "--init"], { harness: "t3" }),
  );
  assert.equal(noCwdWithAssets.status, 200, noCwdWithAssets.body);
  const r2 = JSON.parse(noCwdWithAssets.body) as { result?: { status: number } };
  assert.equal(r2.result?.status, 0, noCwdWithAssets.body);
  assert.equal(statSync(`${daemonCwd}/created.yaml`).mode & 0o077, 0);

  // With absolute cwd and relative --assets: resolves against supplied cwd, using daemon's env/umask.
  const withCwdAndAssets = await postJsonRpc(
    runtime,
    probeCall("http-3", ["--assets", "other.yaml"], { cwd: otherCwd, harness: "t3" }),
  );
  assert.equal(withCwdAndAssets.status, 200, withCwdAndAssets.body);
  const r3 = JSON.parse(withCwdAndAssets.body) as { result?: { status: number; stdout: string } };
  assert.equal(r3.result?.status, 0, withCwdAndAssets.body);
  assert.ok(r3.result.stdout.includes("from-other-cwd"), withCwdAndAssets.body);

  // With absolute cwd and without --assets: still uses daemon's env (AGENT_ORCHESTRATION_ASSETS).
  const withCwdNoAssets = await postJsonRpc(
    runtime,
    probeCall("http-4", [], { cwd: otherCwd, harness: "t3" }),
  );
  assert.equal(withCwdNoAssets.status, 200, withCwdNoAssets.body);
  const r4 = JSON.parse(withCwdNoAssets.body) as { result?: { status: number; stdout: string } };
  assert.equal(r4.result?.status, 0, withCwdNoAssets.body);
  assert.ok(r4.result.stdout.includes("from-daemon-env"), withCwdNoAssets.body);

  // Verify the TS backend answered all four calls with zero fallbacks.
  const health = await postJsonRpc(runtime, {
    jsonrpc: "2.0",
    id: "health",
    method: "daemon.health",
  });
  const parsedHealth = JSON.parse(health.body) as {
    result?: { ts_backend?: boolean; fallbacks?: number };
  };
  assert.equal(parsedHealth.result?.ts_backend, true, health.body);
  assert.equal(parsedHealth.result.fallbacks, 0, health.body);

  // Omitted harness also answers cleanly (via Python fallback) without refusing omitted context.
  const omittedHarness = await postJsonRpc(runtime, probeCall("http-5", []));
  assert.equal(omittedHarness.status, 200, omittedHarness.body);
  const r5 = JSON.parse(omittedHarness.body) as { result?: { status: number; stdout: string } };
  assert.equal(r5.result?.status, 0, omittedHarness.body);
  assert.ok(r5.result.stdout.includes("from-daemon-env"), omittedHarness.body);
});

await test("UDS daemon.hello without context answers probe using the daemon cwd, env and umask (row 6)", async (t) => {
  const { runtime, meta, daemonCwd, otherCwd } = await startDaemon(t, setupWorkDirs);

  const hello = {
    jsonrpc: "2.0",
    id: "hello",
    method: "daemon.hello",
    engine_version: meta.engineVersion,
    engine_root: meta.engineRoot,
    engine_id: meta.engineId,
    scripts_id: meta.scriptsId,
  };
  const replies = (await sendUds(runtime.uds_path, [
    hello,
    probeCall("uds-1", [], { harness: "t3" }),
    probeCall("uds-2", ["--assets", "uds-init.yaml", "--init"], { harness: "t3" }),
    probeCall("uds-3", ["--assets", "other.yaml"], { cwd: otherCwd, harness: "t3" }),
    { jsonrpc: "2.0", id: "health", method: "daemon.health" },
    probeCall("uds-4", ["--assets", "other.yaml"], { cwd: otherCwd }),
  ])) as {
    id: string;
    result?: { status?: number; stdout?: string; ts_backend?: boolean; fallbacks?: number };
    error?: unknown;
  }[];

  assert.equal(replies[0]?.error, undefined, JSON.stringify(replies[0]));
  assert.equal(replies[1]?.result?.status, 0, JSON.stringify(replies[1]));
  assert.equal(
    replies[1].result.stdout?.includes("from-daemon-env"),
    true,
    JSON.stringify(replies[1]),
  );
  assert.equal(replies[2]?.result?.status, 0, JSON.stringify(replies[2]));
  assert.equal(statSync(`${daemonCwd}/uds-init.yaml`).mode & 0o077, 0);
  assert.equal(replies[3]?.result?.status, 0, JSON.stringify(replies[3]));
  assert.equal(
    replies[3].result.stdout?.includes("from-other-cwd"),
    true,
    JSON.stringify(replies[3]),
  );
  assert.equal(replies[4]?.result?.ts_backend, true, JSON.stringify(replies[4]));
  assert.equal(replies[4].result.fallbacks, 0, JSON.stringify(replies[4]));
  assert.equal(replies[5]?.result?.status, 0, JSON.stringify(replies[5]));
  assert.equal(
    replies[5].result.stdout?.includes("from-other-cwd"),
    true,
    JSON.stringify(replies[5]),
  );
});

await test("rpc-worker resolves valid relative/symlinked dirs and rejects invalid dirs as Python (row 7)", async (t) => {
  const { cli, dir, runtime, meta, daemonCwd } = await startDaemon(t, (root) => {
    const daemonDir = `${root}/daemon-work`;
    const subDir = `${daemonDir}/sub`;
    const noExecDir = `${daemonDir}/noexec`;
    mkdirSync(subDir, { recursive: true });
    mkdirSync(noExecDir, { recursive: true });
    writeFileSync(`${daemonDir}/assets.yaml`, poolAssets("from-work", "~/absent"), {
      mode: 0o600,
    });
    writeFileSync(`${subDir}/assets.yaml`, poolAssets("from-sub", "~/absent"), {
      mode: 0o600,
    });
    symlinkSync("sub", `${daemonDir}/linksub`);
    chmodSync(noExecDir, 0o600);
    return { daemonCwd: daemonDir, otherCwd: subDir };
  });
  t.after(() => {
    try {
      chmodSync(`${daemonCwd}/noexec`, 0o700);
    } catch {
      // Directory already removed by daemon-fixture cleanup.
    }
  });

  // HTTP and UDS reject relative and invalid cwd with -32602 without running the command.
  const httpReply = await postJsonRpc(
    runtime,
    probeCall("rel-http", ["--assets", "assets.yaml"], { cwd: ".", harness: "t3" }),
  );
  assert.equal(httpReply.status, 200, httpReply.body);
  assert.equal(
    (JSON.parse(httpReply.body) as { error?: { code: number } }).error?.code,
    -32602,
    httpReply.body,
  );

  const udsReplies = (await sendUds(runtime.uds_path, [
    {
      jsonrpc: "2.0",
      id: "hello",
      method: "daemon.hello",
      engine_version: meta.engineVersion,
      engine_root: meta.engineRoot,
      engine_id: meta.engineId,
      scripts_id: meta.scriptsId,
    },
    probeCall("rel-uds", ["--assets", "assets.yaml"], { cwd: "sub", harness: "t3" }),
    probeCall("bad-uds", ["--assets", "assets.yaml"], {
      cwd: `${daemonCwd}/missing`,
      harness: "t3",
    }),
  ])) as { error?: { code: number } }[];
  assert.equal(udsReplies[1]?.error?.code, -32602, JSON.stringify(udsReplies[1]));
  assert.equal(udsReplies[2]?.error?.code, -32602, JSON.stringify(udsReplies[2]));

  // rpc-worker resolves valid directories (absolute, ".", relative "sub", symlink "linksub")
  // and rejects invalid directories (missing, regular file, empty string, non-searchable dir).
  const workerEnv = { ...process.env };
  const cases = [
    {
      id: "abs",
      ctx: { cwd: daemonCwd, env: workerEnv, umask: 0o077 },
      ok: true,
      idHit: "from-work",
    },
    { id: "dot", ctx: { cwd: ".", env: workerEnv, umask: 0o077 }, ok: true, idHit: "from-work" },
    { id: "dot-nomask", ctx: { cwd: "." }, ok: true, idHit: "from-work" },
    { id: "sub", ctx: { cwd: "sub", env: workerEnv, umask: 0o077 }, ok: true, idHit: "from-sub" },
    {
      id: "link",
      ctx: { cwd: "linksub", env: workerEnv, umask: 0o077 },
      ok: true,
      idHit: "from-sub",
    },
    { id: "missing", ctx: { cwd: "missing-dir", env: workerEnv, umask: 0o077 }, ok: false },
    { id: "file", ctx: { cwd: "assets.yaml", env: workerEnv, umask: 0o077 }, ok: false },
    { id: "empty", ctx: { cwd: "", env: workerEnv, umask: 0o077 }, ok: false },
    { id: "noexec", ctx: { cwd: "noexec", env: workerEnv, umask: 0o077 }, ok: false },
  ];
  const input = cases
    .map(({ id, ctx }) => {
      const req = probeCall(id, ["--assets", "assets.yaml"], { harness: "t3" });
      return `${JSON.stringify(ctx)}\t${JSON.stringify(req)}\n`;
    })
    .join("");

  const py = spawnSync("python3", ["-I", `${dir}/engine/bridge.py`, "--serve"], {
    cwd: daemonCwd,
    env: workerEnv,
    encoding: "utf8",
    input,
    timeout: 15_000,
  });
  assert.ifError(py.error);
  assert.equal(py.status, 0, py.stderr);
  const worker = spawnSync(process.execPath, [cli, "--rpc-worker", "--no-durable"], {
    cwd: daemonCwd,
    env: workerEnv,
    encoding: "utf8",
    input,
    timeout: 15_000,
  });
  assert.ifError(worker.error);
  assert.equal(worker.status, 0, worker.stderr);

  const expected = py.stdout
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  const actual = worker.stdout
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line));
  assert.deepEqual(actual, expected);

  cases.forEach((spec, index) => {
    const reply = actual[index] as {
      result?: { status: number; stdout: string };
      error?: { code: number; message: string };
    };
    if (spec.ok) {
      assert.equal(reply.result?.status, 0, JSON.stringify(reply));
      assert.ok(reply.result.stdout.includes(spec.idHit ?? ""), JSON.stringify(reply));
    } else {
      assert.equal(reply.error?.code, -32602, JSON.stringify(reply));
      assert.equal(reply.error.message, "Invalid cwd", JSON.stringify(reply));
    }
  });
});
