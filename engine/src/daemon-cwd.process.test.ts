import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import process from "node:process";
import test from "node:test";

import { client, isolate } from "../tooling/daemon-fixture.ts";
import { socketPath } from "./daemon-checkout.ts";

await test("requests from distinct directories share one daemon with exact os.getcwd() parity", async (t) => {
  const { dir, start, cli } = isolate(t);
  const daemonDir = dir + "/daemon-cwd";
  const wtA = dir + "/wt-a";
  const wtB = dir + "/wt-b";
  for (const d of [daemonDir, wtA, wtB]) mkdirSync(d);
  writeFileSync(dir + "/assets.yaml", "preferences:\n  daemon:\n    mode: on\n");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: daemonDir, env: gitEnv }).status, 0);
  assert.equal(
    spawnSync("git", ["remote", "add", "origin", "https://example.com/org/repo-a.git"], {
      cwd: daemonDir,
      env: gitEnv,
    }).status,
    0,
  );
  assert.equal(
    spawnSync("git", ["commit", "--allow-empty", "-q", "-m", "init"], {
      cwd: daemonDir,
      env: gitEnv,
    }).status,
    0,
  );
  writeFileSync(
    wtB + "/local-plan.md",
    "# Plan B\n\n## Current state\n\n### Items\n| Item | What | State | PR / issue | Needs owner |\n|---|---|---|---|---|\n| B1 | test | pending | | no |\n",
  );
  const prevCwd = process.cwd();
  process.chdir(daemonDir);
  t.after(() => process.chdir(prevCwd));
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const rpc = (cwd: string, payload: object, extraEnv: NodeJS.ProcessEnv = {}) => {
    const res = spawnSync(process.execPath, [cli, "--rpc"], {
      cwd,
      env: { ...process.env, ...extraEnv },
      input: JSON.stringify(payload),
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const health = (cwd: string) =>
    JSON.parse(rpc(cwd, { jsonrpc: "2.0", id: 1, method: "daemon.health" })) as {
      result: { pid: number };
    };
  assert.equal(health(wtA).result.pid, child.pid);
  assert.equal(health(wtB).result.pid, child.pid);

  // scope --base HEAD must fail on non-git wtB (not leak daemonDir's git repo).
  const scopeB = rpc(wtB, {
    jsonrpc: "2.0",
    id: 10,
    method: "query",
    params: { command: "scope", argv: ["--base", "HEAD"] },
  });
  assert.ok(scopeB.includes("not a git repository"), scopeB);
  const scopeA = rpc(daemonDir, {
    jsonrpc: "2.0",
    id: 11,
    method: "query",
    params: { command: "scope", argv: ["--base", "HEAD"] },
  });
  assert.ok(scopeA.includes('"status":0'), scopeA);

  // plan-check -- local-plan.md must resolve against wtB (not daemonDir).
  const planB = rpc(wtB, {
    jsonrpc: "2.0",
    id: 12,
    method: "query",
    params: { command: "plan-check", argv: ["--", "local-plan.md"] },
  });
  assert.ok(planB.includes('"status":0'), planB);

  const logReq = (repo: string | undefined, label: string, key: string) => ({
    jsonrpc: "2.0",
    id: 2,
    method: "mutate",
    params: {
      command: "log",
      argv: [
        "--ledger",
        "rel.jsonl",
        ...(repo === undefined ? [] : ["--repo", repo]),
        "--ref",
        label,
        "--complexity",
        "standard",
        "--risk",
        "low",
        "--provider",
        "codex",
        "--model",
        "gpt-6.2-sol",
        "--effort",
        "low",
        "--idempotency-key",
        key,
      ],
    },
  });
  // log without --repo in non-git wtB must NOT silently inherit daemonDir's repo-a.
  const noRepoB = rpc(wtB, logReq(undefined, "wrong-repo", "k-no-repo"));
  assert.ok(noRepoB.includes("cannot derive a repository name"), noRepoB);

  // log without --repo in daemonDir derives repo-a; explicit --repo in wtA/wtB isolates cleanly.
  assert.ok(rpc(daemonDir, logReq(undefined, "from-daemon", "k-d")).includes('"status":0'));
  assert.ok(readFileSync(daemonDir + "/rel.jsonl", "utf8").includes("repo-a"));
  assert.ok(rpc(wtA, logReq("repo-wt-a", "from-wt-a", "k-wt-a")).includes('"status":0'));
  const keyedReq = logReq("repo-wt-b", "from-wt-b", "k-wt-b");
  const keyedRemoteReply = rpc(wtB, keyedReq);
  assert.ok(keyedRemoteReply.includes('"status":0'), keyedRemoteReply);

  assert.equal(existsSync(socketPath() + ".fallbacks"), false);
  assert.ok(readFileSync(wtA + "/rel.jsonl", "utf8").includes("from-wt-a"));
  assert.ok(!readFileSync(wtA + "/rel.jsonl", "utf8").includes("from-wt-b"));
  assert.ok(readFileSync(wtB + "/rel.jsonl", "utf8").includes("from-wt-b"));
  assert.ok(!readFileSync(wtB + "/rel.jsonl", "utf8").includes("from-daemon"));

  // Exact os.getcwd() parity: local retry in wtB with the same idempotency key succeeds.
  assert.equal(rpc(wtB, keyedReq, { AO_NO_DAEMON: "1" }), keyedRemoteReply);

  const hist = (cwd: string) =>
    rpc(cwd, {
      jsonrpc: "2.0",
      id: 3,
      method: "query",
      params: { command: "history", argv: ["--ledger", "rel.jsonl"] },
    });
  assert.ok(hist(wtA).includes("from-wt-a"));
  assert.ok(!hist(wtA).includes("from-wt-b"));
  assert.ok(hist(wtB).includes("from-wt-b"));
  assert.ok(!hist(wtB).includes("from-wt-a"));

  // Deleted/inaccessible cwd returns -32602 without killing the worker or leaking cwd.
  const copy = await client(dir);
  const socket = createConnection(socketPath());
  t.after(() => {
    socket.destroy();
  });
  const lines: string[] = [];
  let buf = "";
  const readLine = async () => {
    while (!lines.length) {
      buf += String((await once(socket, "data"))[0]);
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      lines.push(...parts);
    }
    return lines.shift() ?? "";
  };
  socket.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "daemon.hello",
      engine_id: copy.engineId,
      scripts_id: copy.scriptsId,
      engine_root: copy.engineRoot,
      engine_version: copy.engineVersion,
      cwd: dir + "/deleted-cwd",
    }) + "\n",
  );
  assert.ok((await readLine()).includes('"result":'));
  socket.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 14,
      method: "query",
      params: { command: "severity" },
    }) + "\n",
  );
  const badCwdReply = await readLine();
  assert.ok(badCwdReply.includes('"code":-32602'), badCwdReply);
  assert.ok(badCwdReply.includes('"id":14'), badCwdReply);
  socket.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 15,
      method: "query",
      cwd: daemonDir,
      params: { command: "scope", argv: ["--base", "HEAD"] },
    }) + "\n",
  );
  assert.ok((await readLine()).includes('"status":0'));

  // Version skew still rejects handshake with -32001.
  const skewSocket = createConnection(socketPath());
  t.after(() => {
    skewSocket.destroy();
  });
  skewSocket.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 0,
      method: "daemon.hello",
      engine_id: copy.engineId,
      scripts_id: copy.scriptsId,
      engine_root: copy.engineRoot,
      engine_version: copy.engineVersion + "x",
      cwd: wtA,
    }) + "\n",
  );
  const skew: unknown = (await once(skewSocket, "data"))[0];
  assert.ok(String(skew).includes('"code":-32001'));
});
