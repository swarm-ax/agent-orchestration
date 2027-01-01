import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

import { nativeWorker } from "../../tooling/tests/native-keyed-worker.ts";
import { makeRepoFixture } from "../commands/landing/node-compositor-fixture.test.ts";
const { executeRpc } = await import("../rpc-executor.ts");

const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
after(() => rmSync(fx.dir, { recursive: true, force: true }));

const env = {
  ...fx.env,
  NODE_OPTIONS: nativeWorker,
  LANG: "C.UTF-8",
  AO_ENGINE: "ts",
  AGENT_ORCHESTRATION_ASSETS: fx.assets,
};
const frame = (command: string, argv: string[], key: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command, argv: [...argv, "--idempotency-key", key] },
  });
beforeEach(() => {
  const state = join(fx.dir, "state");
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state);
  writeFileSync(fx.assets, "preferences: {}\n");
});
for (const [cwd, note] of [
  [fx.repo, "/dev/stdin"],
  ["/dev", "stdin"],
] as const)
  void test("log accepts literal " + note, () => {
    const req = frame(
      "log",
      ["--event", "friction", "--ref", "beds", "--note", note],
      "note-" + note.length,
    );
    const reply = executeRpc(Buffer.from(req), JSON.parse(JSON.stringify({ cwd, env, umask: 63 })));
    if (cwd === "/dev") {
      const oracleDir = join(fx.dir, "oracle");
      const assets = join(oracleDir, "assets.yaml");
      mkdirSync(oracleDir);
      writeFileSync(assets, readFileSync(fx.assets));
      const python = spawnSync(
        "python3",
        ["-IB", join(import.meta.dirname, "../../bridge.py"), "--serve"],
        {
          encoding: "utf8",
          timeout: 20000,
          input:
            JSON.stringify({
              cwd,
              env: {
                ...env,
                AO_ENGINE: "python",
                AGENT_ORCHESTRATION_ASSETS: assets,
                XDG_STATE_HOME: oracleDir,
              },
              umask: 63,
            }) +
            "\t" +
            req +
            "\n",
        },
      );
      assert.equal(python.status, 0, python.stderr);
      assert.deepEqual(JSON.parse(reply ?? "null"), JSON.parse(python.stdout));
      const row = (dir: string) => {
        const {
          idempotency_key: _key,
          ts: _timestamp,
          ...entry
        } = JSON.parse(readFileSync(join(dir, "ledger.jsonl"), "utf8")) as Record<string, unknown>;
        return entry;
      };
      assert.deepEqual(row(join(fx.dir, "state")), row(oracleDir));
      return;
    }
    assert.partialDeepStrictEqual(JSON.parse(reply ?? "null") as unknown, {
      result: { status: 0 },
    });
  });

symlinkSync("/dev/stdin", join(fx.repo, "link-to-stdin"));
const readers = [
  ...["link-to-stdin", "/proc/thread-self/fd/0", "~/stdin"].map((path) => ({
    name: "review report via " + path,
    command: "review-round",
    argv: ["--ref", "beds", "--run-id", "round-a", "--from-report", path],
  })),
  {
    name: "land-check catalog",
    command: "land-check",
    argv: [
      "--ref",
      "github.com/org/demo#15",
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--base",
      fx.base,
      "--head",
      fx.head,
      "--catalog",
      "link-to-stdin",
    ],
  },
];
for (const [index, { name, command, argv }] of readers.entries())
  void test(name + " leaves the frame pipe intact", { skip: process.platform !== "linux" }, () => {
    const req = frame(command, argv, "pipe-" + String(index));
    // subprocess.PIPE creates a POSIX pipe. Node's spawn would use a socket pair.
    const result = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        `
import json, select, subprocess, sys
worker = subprocess.Popen(sys.argv[1:] + ["--rpc-worker"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    for i, line in enumerate(sys.stdin):
        worker.stdin.write(line.encode())
        worker.stdin.flush()
        assert select.select([worker.stdout], [], [], 6)[0], i
        reply = json.loads(worker.stdout.readline())
        if i == 1 and reply == {"status": "defer"}:
            continue
        assert reply.get("id") == i, reply
        if i == 1:
            assert reply["result"]["status"] != 0, reply
finally:
    worker.stdin.close()
    worker.wait(timeout=4)
`,
        process.execPath,
        join(import.meta.dirname, "../cli.ts"),
      ],
      {
        cwd: fx.repo,
        encoding: "utf8",
        timeout: 25000,
        input: [0, 1, 2]
          .map(
            (id) =>
              JSON.stringify({ cwd: fx.repo, env: { ...env, HOME: "/dev" }, umask: 63 }) +
              "\t" +
              (id === 1
                ? req
                : JSON.stringify({
                    jsonrpc: "2.0",
                    id,
                    method: "query",
                    params: { command: "severity" },
                  })) +
              "\n",
          )
          .join(""),
      },
    );
    assert.equal(result.status, 0, result.stderr);
  });

for (const engine of ["ts", "hybrid", undefined])
  void test("permit preserves engine routing for " + String(engine), () => {
    writeFileSync(fx.assets, "preferences: {runtime: {engine: ts}}\n");
    const ctx = JSON.parse(
      JSON.stringify({ cwd: fx.repo, env: { ...env, AO_ENGINE: engine }, umask: 63 }),
    ) as unknown;
    const request = (run: string) =>
      Buffer.from(frame("review-round", ["--self", "--ref", "beds", "--run-id", run], run));
    for (const permit of [undefined, () => true]) {
      const result = executeRpc(request(permit ? "permitted" : "direct"), ctx, permit);
      if (engine === "hybrid") assert.equal(result, undefined);
      else
        assert.partialDeepStrictEqual(JSON.parse(result ?? "null") as unknown, {
          result: { status: 0 },
        });
    }
  });
