import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import test from "node:test";

import { client, isolate } from "../../../tooling/daemon-fixture.ts";
import { lines } from "../../daemon-frames.ts";

const NOW = "2026-12-31T10:00:00+00:00";
const DAEMON_UMASK = 0o027;
const SESSION = `{"timestamp":"${NOW}","payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":92,"window_minutes":300,"resets_at":"2026-12-31T13:00:00Z"}}}}\n`;
const poolAssets = (id: string, codexHome: string) =>
  `version: 1\nproviders:\n  - id: ${id}\n    probe: {kind: codex, codex_home: ${codexHome}}\n`;

type Runtime = {
  pid: number;
  engine_version: string;
  uds_path: string;
  http_url: string;
  token: string;
};

function allowlistedEnv(dir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: dir,
    TMPDIR: `${dir}/tmp`,
    XDG_RUNTIME_DIR: dir,
    XDG_CONFIG_HOME: `${dir}/xdg-config`,
    XDG_STATE_HOME: `${dir}/xdg-state`,
    AGENT_ORCHESTRATION_ASSETS: `${dir}/assets.yaml`,
    CODEX_HOME: `${dir}/empty-codex`,
    CLAUDE_CONFIG_DIR: `${dir}/empty-claude`,
    AO_NO_DAEMON: "0",
    AO_OFFLINE: "1",
    AO_HOST_ID: "fixture",
    AO_LEDGER_CACHE: "0",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    T3CODE_THREAD_ID: "fixture",
    ...extra,
  };
}

function setupPoisonDir(root: string): Record<string, string> {
  const poison = `${root}/poison`;
  mkdirSync(`${poison}/codex/sessions/2026/12/31`, { recursive: true });
  mkdirSync(`${poison}/claude`, { recursive: true });
  mkdirSync(`${poison}/xdg-cfg/agent-orchestration`, { recursive: true });
  mkdirSync(`${poison}/xdg-state`, { recursive: true });
  writeFileSync(`${poison}/assets.yaml`, poolAssets("poison-env-assets", `${poison}/codex`), {
    mode: 0o600,
  });
  writeFileSync(
    `${poison}/xdg-cfg/agent-orchestration/assets.yaml`,
    poolAssets("poison-xdg-assets", `${poison}/codex`),
    { mode: 0o600 },
  );
  writeFileSync(`${poison}/codex/sessions/2026/12/31/rollout-poison.jsonl`, SESSION, {
    mode: 0o600,
  });
  return {
    CODEX_HOME: `${poison}/codex`,
    CLAUDE_CONFIG_DIR: `${poison}/claude`,
    GEMINI_HOME: `${poison}/gemini`,
    ANTIGRAVITY_HOME: `${poison}/agy`,
    XDG_CONFIG_HOME: `${poison}/xdg-cfg`,
    XDG_STATE_HOME: `${poison}/xdg-state`,
    AGENT_ORCHESTRATION_ASSETS: `${poison}/assets.yaml`,
    AO_ENGINE: "python",
  };
}

async function startDaemon(
  t: test.TestContext,
  setup: (dir: string) => { daemonCwd: string; otherCwd: string },
  extraEnv: Record<string, string> = {},
) {
  const savedEnv = { ...process.env };
  const previousCwd = process.cwd();
  const previousMask = process.umask(DAEMON_UMASK);
  const poisonEnv = setupPoisonDir(savedEnv.TMPDIR ?? "/tmp");
  // Poison parent env first to verify allowlistedEnv drops all ambient account variables.
  process.env = {
    ...poisonEnv,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: savedEnv.HOME,
    TMPDIR: savedEnv.TMPDIR,
  };
  const { dir, cli, start } = isolate(t);
  for (const sub of ["tmp", "xdg-config", "xdg-state", "empty-codex", "empty-claude"])
    mkdirSync(`${dir}/${sub}`, { recursive: true });
  const daemonEnv = allowlistedEnv(dir, extraEnv);
  process.env = { ...daemonEnv };
  t.after(() => {
    process.chdir(previousCwd);
    process.umask(previousMask);
    process.env = savedEnv;
  });
  const dirs = setup(dir);
  process.chdir(dirs.daemonCwd);
  const child = start("60", "0");
  await once(child.stdout, "data", { signal: AbortSignal.timeout(30_000) });
  const meta = await client(dir);
  const runtime = JSON.parse(readFileSync(meta.runtimePath(meta.socketPath()), "utf8")) as Runtime;
  assert.equal(runtime.pid, child.pid);
  return { dir, cli, runtime, meta, daemonEnv, ...dirs };
}

function postJsonRpc(runtime: Runtime, payload: unknown) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const req = httpRequest(
      runtime.http_url,
      {
        method: "POST",
        path: "/mcp",
        agent: false,
        signal: AbortSignal.timeout(15_000),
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
  const signal = AbortSignal.timeout(15_000);
  const socket = createConnection(udsPath);
  const onAbort = () => socket.destroy(new Error("UDS timeout"));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await once(socket, "connect", { signal });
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
  } finally {
    signal.removeEventListener("abort", onAbort);
    socket.destroy();
  }
}

function probeCall(id: string, argv: string[], options: { cwd?: string } = {}) {
  return {
    jsonrpc: "2.0",
    id,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    method: "mutate",
    params: { command: "probe", argv: [...argv, "--now", NOW], harness: "t3" },
  };
}

function setupWorkDirs(root: string) {
  const daemonDir = `${root}/daemon-work`;
  const otherDir = `${root}/other-work`;
  const pyOracleDir = `${root}/py-oracle`;
  const codexDir = `${root}/codex-acct`;
  for (const d of [daemonDir, otherDir, pyOracleDir, `${codexDir}/sessions/2026/12/31`])
    mkdirSync(d, { recursive: true });
  writeFileSync(`${codexDir}/sessions/2026/12/31/rollout-one.jsonl`, SESSION, { mode: 0o600 });
  writeFileSync(`${root}/assets.yaml`, poolAssets("from-daemon-env", `${root}/absent-env`), {
    mode: 0o600,
  });
  writeFileSync(`${daemonDir}/local.yaml`, poolAssets("from-daemon-cwd", `${root}/absent-local`), {
    mode: 0o600,
  });
  writeFileSync(`${daemonDir}/umask.yaml`, poolAssets("codex", codexDir), { mode: 0o600 });
  writeFileSync(`${otherDir}/other.yaml`, poolAssets("from-other-cwd", `${root}/absent-other`), {
    mode: 0o600,
  });
  writeFileSync(`${pyOracleDir}/umask.yaml`, poolAssets("codex", codexDir), { mode: 0o600 });
  return { daemonCwd: daemonDir, otherCwd: otherDir };
}

function runPythonOracle(
  dir: string,
  daemonCwd: string,
  daemonEnv: Record<string, string>,
  calls: { id: string; cwd?: string; argv: string[] }[],
) {
  const input = calls
    .map(({ id, cwd, argv }) => {
      const ctx = { cwd: cwd ?? daemonCwd, env: daemonEnv, umask: DAEMON_UMASK };
      return `${JSON.stringify(ctx)}\t${JSON.stringify(probeCall(id, argv))}\n`;
    })
    .join("");
  const py = spawnSync("python3", ["-I", `${dir}/engine/bridge.py`, "--serve"], {
    cwd: daemonCwd,
    env: daemonEnv,
    encoding: "utf8",
    input,
    timeout: 30_000,
  });
  assert.ifError(py.error);
  assert.equal(py.signal, null);
  assert.equal(py.status, 0, py.stderr);
  return py.stdout
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          id: string;
          result?: { status: number; stdout: string; stderr: string };
        },
    );
}

for (const allowPython of [true, false]) {
  const label = allowPython ? "default" : "AO_ALLOW_PYTHON=0";

  await test(`HTTP and UDS omitted context match Python (${label}, rows 5-6)`, async (t) => {
    const extra = allowPython ? {} : { AO_ALLOW_PYTHON: "0" };
    const { dir, runtime, meta, daemonCwd, otherCwd, daemonEnv } = await startDaemon(
      t,
      setupWorkDirs,
      extra,
    );
    const oracleCwd = `${dir}/py-oracle`;

    const httpCalls = [
      { id: "http-1", argv: [] },
      {
        id: "http-2",
        argv: [
          "--assets",
          "umask.yaml",
          "--ledger",
          "umask-dir/ledger.jsonl",
          "--provider",
          "codex",
        ],
      },
      { id: "http-3", cwd: otherCwd, argv: ["--assets", "other.yaml"] },
      { id: "http-4", cwd: otherCwd, argv: [] },
    ];
    const httpOracle = runPythonOracle(dir, oracleCwd, daemonEnv, httpCalls);
    const httpReplies: typeof httpOracle = [];
    for (const call of httpCalls) {
      const res = await postJsonRpc(
        runtime,
        probeCall(call.id, call.argv, call.cwd === undefined ? {} : { cwd: call.cwd }),
      );
      assert.equal(res.status, 200, res.body);
      httpReplies.push(JSON.parse(res.body) as (typeof httpOracle)[number]);
    }
    assert.deepEqual(httpReplies, httpOracle);
    const [h0, , h2, h3] = httpReplies;
    assert.equal(h0?.result?.stdout.includes("from-daemon-env"), true);
    assert.equal(h2?.result?.stdout.includes("from-other-cwd"), true);
    assert.equal(h3?.result?.stdout.includes("from-daemon-env"), true);
    assert.equal(statSync(`${daemonCwd}/umask-dir`).mode & 0o777, 0o750);
    assert.equal(statSync(`${daemonCwd}/umask-dir/ledger.jsonl`).mode & 0o777, 0o640);
    assert.equal(h0.result.stdout.includes("poison"), false);

    const udsCalls = [
      { id: "uds-1", argv: [] },
      {
        id: "uds-2",
        argv: [
          "--assets",
          "umask.yaml",
          "--ledger",
          "uds-umask-dir/ledger.jsonl",
          "--provider",
          "codex",
        ],
      },
      { id: "uds-3", cwd: otherCwd, argv: ["--assets", "other.yaml"] },
      { id: "uds-4", cwd: otherCwd, argv: [] },
    ];
    const udsOracle = runPythonOracle(dir, oracleCwd, daemonEnv, udsCalls);
    const hello = {
      jsonrpc: "2.0",
      id: "hello",
      method: "daemon.hello",
      engine_version: meta.engineVersion,
      engine_root: meta.engineRoot,
      engine_id: meta.engineId,
      scripts_id: meta.scriptsId,
    };
    const udsReplies = (await sendUds(runtime.uds_path, [
      hello,
      ...udsCalls.map((c) => probeCall(c.id, c.argv, c.cwd === undefined ? {} : { cwd: c.cwd })),
      { jsonrpc: "2.0", id: "health", method: "daemon.health" },
    ])) as {
      id: string;
      result?: {
        status?: number;
        stdout?: string;
        stderr?: string;
        ts_backend?: boolean;
        fallbacks?: number;
      };
      error?: unknown;
    }[];
    assert.equal(udsReplies[0]?.error, undefined, JSON.stringify(udsReplies[0]));
    assert.deepEqual(udsReplies.slice(1, 5), udsOracle);
    assert.equal(statSync(`${daemonCwd}/uds-umask-dir`).mode & 0o777, 0o750);
    assert.equal(statSync(`${daemonCwd}/uds-umask-dir/ledger.jsonl`).mode & 0o777, 0o640);
    assert.equal(udsReplies[5]?.result?.ts_backend, true, JSON.stringify(udsReplies[5]));
    assert.equal(udsReplies[5].result.fallbacks, 0, JSON.stringify(udsReplies[5]));
  });
}

await test("rpc-worker resolves valid dirs and HTTP/UDS/worker reject invalid dirs with zero effects (row 7)", async (t) => {
  const { cli, dir, runtime, meta, daemonCwd, daemonEnv } = await startDaemon(t, (root) => {
    const daemonDir = `${root}/daemon-work`;
    const subDir = `${daemonDir}/sub`;
    const noExecDir = `${daemonDir}/noexec`;
    mkdirSync(subDir, { recursive: true });
    mkdirSync(noExecDir, { recursive: true });
    writeFileSync(`${daemonDir}/assets.yaml`, poolAssets("from-work", `${root}/absent`), {
      mode: 0o600,
    });
    writeFileSync(`${subDir}/assets.yaml`, poolAssets("from-sub", `${root}/absent`), {
      mode: 0o600,
    });
    symlinkSync("sub", `${daemonDir}/linksub`);
    if (process.geteuid?.() !== 0) chmodSync(noExecDir, 0o600);
    return { daemonCwd: daemonDir, otherCwd: subDir };
  });
  t.after(() => {
    try {
      chmodSync(`${daemonCwd}/noexec`, 0o700);
    } catch {
      // Directory already removed by daemon-fixture cleanup.
    }
  });

  const beforeFiles = readdirSync(daemonCwd).sort();
  const httpReply = await postJsonRpc(
    runtime,
    probeCall("rel-http", ["--assets", "created-bad.yaml", "--init"], { cwd: "." }),
  );
  assert.equal(httpReply.status, 200, httpReply.body);
  assert.equal(
    (JSON.parse(httpReply.body) as { error?: { code: number } }).error?.code,
    -32602,
    httpReply.body,
  );
  assert.equal(existsSync(`${daemonCwd}/created-bad.yaml`), false);
  assert.deepEqual(readdirSync(daemonCwd).sort(), beforeFiles);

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
    probeCall("rel-uds", ["--assets", "created-bad.yaml", "--init"], { cwd: "sub" }),
    probeCall("bad-uds", ["--assets", "created-bad.yaml", "--init"], {
      cwd: `${daemonCwd}/missing`,
    }),
  ])) as { error?: { code: number } }[];
  assert.equal(udsReplies[1]?.error?.code, -32602, JSON.stringify(udsReplies[1]));
  assert.equal(udsReplies[2]?.error?.code, -32602, JSON.stringify(udsReplies[2]));
  assert.equal(existsSync(`${daemonCwd}/sub/created-bad.yaml`), false);
  assert.deepEqual(readdirSync(daemonCwd).sort(), beforeFiles);

  const cases: { id: string; ctx: unknown; ok: boolean; idHit?: string }[] = [
    {
      id: "abs",
      ctx: { cwd: daemonCwd, env: daemonEnv, umask: DAEMON_UMASK },
      ok: true,
      idHit: "from-work",
    },
    {
      id: "dot",
      ctx: { cwd: ".", env: daemonEnv, umask: DAEMON_UMASK },
      ok: true,
      idHit: "from-work",
    },
    { id: "dot-nomask", ctx: { cwd: "." }, ok: true, idHit: "from-work" },
    {
      id: "sub",
      ctx: { cwd: "sub", env: daemonEnv, umask: DAEMON_UMASK },
      ok: true,
      idHit: "from-sub",
    },
    {
      id: "link",
      ctx: { cwd: "linksub", env: daemonEnv, umask: DAEMON_UMASK },
      ok: true,
      idHit: "from-sub",
    },
    { id: "missing", ctx: { cwd: "missing-dir", env: daemonEnv, umask: DAEMON_UMASK }, ok: false },
    { id: "file", ctx: { cwd: "assets.yaml", env: daemonEnv, umask: DAEMON_UMASK }, ok: false },
    { id: "empty", ctx: { cwd: "", env: daemonEnv, umask: DAEMON_UMASK }, ok: false },
  ];
  if (process.geteuid?.() !== 0)
    cases.push({
      id: "noexec",
      ctx: { cwd: "noexec", env: daemonEnv, umask: DAEMON_UMASK },
      ok: false,
    });

  const input = cases
    .map(
      ({ id, ctx }) =>
        `${JSON.stringify(ctx)}\t${JSON.stringify(probeCall(id, ["--assets", "assets.yaml"]))}\n`,
    )
    .join("");
  const py = spawnSync("python3", ["-I", `${dir}/engine/bridge.py`, "--serve"], {
    cwd: daemonCwd,
    env: daemonEnv,
    encoding: "utf8",
    input,
    timeout: 30_000,
  });
  assert.ifError(py.error);
  assert.equal(py.signal, null);
  assert.equal(py.status, 0, py.stderr);
  const worker = spawnSync(process.execPath, [cli, "--rpc-worker", "--no-durable"], {
    cwd: daemonCwd,
    env: daemonEnv,
    encoding: "utf8",
    input,
    timeout: 30_000,
  });
  assert.ifError(worker.error);
  assert.equal(worker.signal, null);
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
