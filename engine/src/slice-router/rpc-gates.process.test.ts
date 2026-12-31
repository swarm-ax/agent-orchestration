import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { appendRow, cleanRow } from "../commands/landing/node-compositor-fixture.test.ts";
import { LanePool } from "../daemon-pool.ts";
import { workerProcess } from "../daemon-worker.ts";
import { transportSend } from "../mcp/proxy.ts";
import {
  fx,
  state,
  ledger,
  store,
  assets,
  env,
  context,
  cli,
  bridge,
  gates,
  request,
  child,
  rpc,
  dispatchArgs,
  read,
  framed,
} from "./rpc-gates-fixture.fixture.ts";

for (const [command, args] of Object.entries(gates)) {
  const req = request(command, args);
  void test(command + " defers before reservation", async () => {
    for (const extra of [
      { AO_ENGINE: "hybrid" },
      { AO_ENGINE: "python" },
      { AO_DAEMON_BACKEND: "python" },
    ])
      assert.equal(await rpc(req, extra), undefined);
    for (const ref of [
      "https://github.com/org/demo/pull/15?x=y",
      "https://u:p@github.com/org/demo/pull/15",
    ])
      assert.equal(
        await rpc(
          request(
            command,
            args.map((x) => (x === "beds" || x.endsWith("#15") ? ref : x)),
          ),
        ),
        undefined,
      );
    assert.equal(await rpc(request(command, [...args, "--idempotency-key=one"])), undefined);
    writeFileSync(fx.assets, "preferences:\n  daemon: {durability: on}\n");
    assert.equal(await rpc(req), undefined);
    assert.equal(existsSync(store), false);
    assert.equal(read(ledger), "");
  });
}

for (const [name, args] of [
  ["a selection", dispatchArgs],
  ["an expected rung", () => gates["dispatch-check"]],
] as const)
  void test(
    "dispatch-check with " + name + " keeps the frame pipe when its assets become a link to it",
    { skip: process.platform !== "linux" },
    () => {
      const req = request("dispatch-check", args(), "swapped");
      const frames = [0, 1, 2].map(
        (id) =>
          JSON.stringify(context) +
          "\t" +
          JSON.stringify(
            id === 1
              ? req
              : { jsonrpc: "2.0", id, method: "query", params: { command: "severity" } },
          ) +
          "\n",
      );
      // subprocess.PIPE creates a POSIX pipe. Node's spawn would use a socket pair.
      const result = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          `
import json, select, subprocess, sys
worker = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
try:
    for i, line in enumerate(sys.stdin):
        worker.stdin.write(line.encode())
        worker.stdin.flush()
        assert select.select([worker.stdout], [], [], 10)[0], i
        reply = json.loads(worker.stdout.readline())
        assert reply.get("id") == i or (i > 0 and reply == {"status": "defer"}), reply
finally:
    worker.kill()
    worker.wait(timeout=4)
`,
          process.execPath,
          "--import",
          join(import.meta.dirname, "../../tooling/tests/rpc-key-preload.ts"),
          cli,
          "--rpc-worker",
        ],
        {
          encoding: "utf8",
          timeout: 40000,
          env: { ...env, PATH: fx.env.PATH, TEST_SWAP: fx.assets },
          input: frames.join(""),
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(fx.assets + ".swapped"), "the swap never happened");
      rmSync(fx.assets);
      rmSync(fx.assets + ".swapped");
    },
  );

void test("caller assets and explicit assets can each veto a gate before receipt lookup", async () => {
  const args = [...gates["review-round"], "--assets", join(state, "selected.yaml")];
  const req = request("review-round", args);
  const selected = join(state, "selected.yaml");
  for (const setting of [
    "daemon: {durability: on}",
    "runtime: {engine: python}",
    "runtime: {slice_overrides: {review-round: python}}",
  ]) {
    writeFileSync(selected, "preferences:\n  " + setting + "\n");
    assert.equal(await rpc(req), undefined);
  }
  writeFileSync(selected, assets);
  writeFileSync(fx.assets, "preferences:\n  runtime: {engine: python}\n");
  assert.equal(await rpc(req), undefined);
  assert.equal(existsSync(store), false);
});

void test("a gate whose receipt expired is admitted as if it had none", async () => {
  const digest = await crypto.subtle.digest("SHA-256", Buffer.from("sample"));
  const receipt = Buffer.from(digest).toString("hex") + ".json";
  const old = (body: object) => {
    rmSync(store, { recursive: true, force: true });
    mkdirSync(store, { mode: 0o700 });
    writeFileSync(join(store, receipt), JSON.stringify(body), { mode: 0o600 });
    utimesSync(join(store, receipt), 1, 1);
  };
  const reservation = { fingerprint: "f".repeat(64), ledger };
  const req = request("land-check", [...gates["land-check"], "--adapter", "missing"]);
  old({ ...reservation, result: { status: 0, stdout: "", stderr: "" }, streams: [], files: [] });
  assert.equal(await rpc(req), undefined);
  assert.deepEqual(readdirSync(store), [receipt]);
  // A receipt without a result never expires: the interrupted call is refused, not run again.
  old(reservation);
  assert.deepEqual(((await rpc(req)) as { error: { code: number } }).error.code, -32000);
});

void test("a gate whose receipt is damaged is refused here, without its checks", async () => {
  const digest = await crypto.subtle.digest("SHA-256", Buffer.from("damaged"));
  const receipt = Buffer.from(digest).toString("hex") + ".json";
  mkdirSync(store, { mode: 0o700 });
  writeFileSync(join(store, receipt), "{", { mode: 0o600 });
  const argv = [...gates["land-check"], "--adapter", "missing"];
  const reply = (await rpc(request("land-check", argv, "damaged"))) as { error: { code: number } };
  assert.equal(reply.error.code, -32000);
  assert.equal(read(join(store, receipt)), "{");
});

void test("a gate whose receipt only Python can read defers without creating a lock", async () => {
  const digest = await crypto.subtle.digest("SHA-256", Buffer.from("linked"));
  const receipt = Buffer.from(digest).toString("hex") + ".json";
  mkdirSync(store, { mode: 0o700 });
  symlinkSync("missing", join(store, receipt));
  assert.equal(await rpc(request("review-round", gates["review-round"], "linked")), undefined);
  assert.deepEqual(readdirSync(store), [receipt]);
  assert.equal(read(ledger), "");
});

void test("explicit harness and a first forge call defer without a gate effect", async () => {
  const req = request("review-round", gates["review-round"]);
  const params = { ...req.params, harness: "t3" };
  assert.equal(await rpc({ ...req, params }), undefined);
  const adapter = join(fx.dir, "adapter");
  const called = join(state, "called");
  writeFileSync(adapter, "#!/bin/sh\ntouch '" + called + "'\nexit 1\n", { mode: 0o755 });
  assert.equal(
    await rpc(
      request("land-check", [
        ...gates["land-check"],
        "--target",
        "github.com/org/demo#15",
        "--adapter",
        adapter,
      ]),
    ),
    undefined,
  );
  assert.equal(existsSync(called), false);
  assert.equal(read(ledger), "");
  assert.equal(existsSync(store), false);
});

void test("RPC keeps gate argument boundaries and validates required groups before keys", async () => {
  const split = request("select", [...gates.select, "--paths", "a.ts"]);
  split.params.argv.push("b.ts");
  assert.equal(await rpc(split), undefined);
  split.params.argv.splice(-3, 2, "--idempotency-key=sample");
  assert.equal(await rpc(split), undefined);
  const missing = request("dispatch-check", ["--ref", "beds"]);
  assert.equal(await rpc(missing), undefined);
  missing.params.argv.splice(-2, 2, "--idempotency-key=");
  assert.equal(await rpc(missing), undefined);
  assert.equal(existsSync(store), false);
});

void test("RPC refuses an empty key or defers to argparse after a boolean", async () => {
  for (const empty of [["--idempotency-key="], ["--idempotency-key", ""]]) {
    const req = request("review-round", gates["review-round"]);
    req.params.argv.splice(-2, 2, ...empty);
    assert.deepEqual(await rpc(req), child(req, true));
    req.params.argv.splice(-empty.length, 0, "--full");
    assert.equal(await rpc(req), undefined);
  }
  assert.equal(existsSync(store), false);
  assert.equal(read(ledger), "");
});

for (const [flag, value] of [
  ["--surface-rule", "BOGUS"],
  ["--coordination", "9"],
] as const)
  void test("RPC leaves invalid " + flag + " to argparse before reservation", async () => {
    const req = request("select", [...gates.select, flag, value]);
    assert.equal(await rpc(req), undefined);
    assert.equal(existsSync(store), false);
    const result = spawnSync("python3", ["-IB", bridge, "--cli", "select", ...req.params.argv], {
      env: { ...env, PATH: fx.env.PATH, AO_ENGINE: "python" },
      timeout: 30000,
    });
    assert.equal(result.status, 2);
    assert.equal(existsSync(store), false);
  });

function approveLanding() {
  const ref = "github.com/org/demo#15";
  appendRow(ledger, {
    ...cleanRow(ref, fx.base, fx.head, "first"),
    ref_identity: {
      version: 1,
      kind: "pr",
      authority: "github.com",
      repo_path: "org/demo",
      item_id: "15",
      proof: { fetch: "github.com/org/demo" },
    },
  });
  return ref;
}

void test("RPC rechecks a stored landing approval after a later review finds problems", async () => {
  const ref = approveLanding();
  const req = request("land-check", gates["land-check"]);
  assert.partialDeepStrictEqual(await rpc(req), { result: { status: 0 } });
  appendRow(ledger, {
    ...cleanRow(ref, fx.base, fx.head, "second"),
    result: "findings",
    ts: "2026-12-26T10:00:00Z",
  });
  const before = read(ledger);
  const held = await rpc(req);
  assert.partialDeepStrictEqual(held, { result: { status: 3 } });
  assert.deepEqual(held, child(req, true));
  assert.equal(read(ledger), before);
});

for (const flag of ["--ledger", "--assets"])
  void test("review-round resolves relative " + flag + " in the caller cwd", () => {
    const file = flag === "--ledger" ? "round.jsonl" : "round.yaml";
    const target = join(fx.repo, flag === "--ledger" ? file : "ledger.jsonl");
    writeFileSync(target, "");
    if (flag === "--assets") writeFileSync(join(fx.repo, file), assets);
    const req = request("review-round", [...gates["review-round"], flag, file]);
    const actual = framed(req, "UTC", "UTC");
    assert.partialDeepStrictEqual(actual, { result: { status: 0 } });
    assert.deepEqual(actual, framed(req, "UTC", "UTC", true));
    assert.ok(read(target).includes("round-a"));
  });

void test("review-round preserves the caller's relative ledger cap", () => {
  const file = "capped.jsonl";
  const target = join(fx.repo, file);
  writeFileSync(target, "");
  const round = (id: string) =>
    request("review-round", ["--self", "--ref", "beds", "--run-id", id, "--ledger", file], id);
  for (const id of ["first", "second"])
    assert.partialDeepStrictEqual(framed(round(id), "UTC", "UTC", true), { result: { status: 0 } });
  const req = round("third");
  assert.deepEqual(framed(req, "UTC", "UTC"), framed(req, "UTC", "UTC", true));
  const reply = JSON.stringify(framed(req, "UTC", "UTC", true));
  assert.ok(reply.includes("2/2") && reply.includes("stop self-review"), reply);
});

const zones = ["UTC", "Pacific/Auckland", undefined];
function zoneRequest(id: string, TZ: string | undefined) {
  const path = join(state, id);
  mkdirSync(path);
  const ap = join(path, "assets.yaml");
  writeFileSync(ap, assets);
  const req = request("review-round", ["--self", "--ref", id, "--run-id", id], id);
  const vars = { ...env, TZ, AGENT_ORCHESTRATION_ASSETS: ap };
  const frame = JSON.stringify({ ...context, env: vars }) + "\t" + JSON.stringify(req);
  return {
    req,
    frame,
    vars,
    verify() {
      const row = JSON.parse(read(join(path, "ledger.jsonl")).trim()) as {
        ref: string;
        ts: string;
      };
      assert.equal(row.ref, id);
      const prior = process.env.TZ;
      try {
        if (TZ === undefined) delete process.env.TZ;
        else process.env.TZ = TZ;
        const offset = -new Date(row.ts).getTimezoneOffset();
        const minutes = Math.abs(offset);
        const pad = (n: number) => String(n).padStart(2, "0");
        assert.ok(
          row.ts.endsWith(
            (offset < 0 ? "-" : "+") + pad(Math.floor(minutes / 60)) + ":" + pad(minutes % 60),
          ),
          row.ts,
        );
      } finally {
        if (prior === undefined) delete process.env.TZ;
        else process.env.TZ = prior;
      }
    },
  };
}
for (const [index, TZ] of zones.entries())
  void test("persistent worker restores TZ between frames " + index, () => {
    const calls = zones.map((tz, i) => zoneRequest("zone-" + i, tz));
    const observed = request(
      "dispatch-check",
      ["--ref", "beds", "--expected", "codex:gpt-6-2-sol@low,default", "--observed", "-"],
      "observed",
    );
    const lines = [
      JSON.stringify(context) + "\t" + JSON.stringify(observed),
      ...calls.map((c) => c.frame),
    ];
    const result = spawnSync(process.execPath, [cli, "--rpc-worker"], {
      cwd: state,
      env: { ...env, TZ },
      encoding: "utf8",
      input: lines.join("\n") + "\n",
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split("\n").length, lines.length);
    for (const c of calls) c.verify();
  });

for (const backend of ["daemon", "pool", "MCP"])
  void test(backend + " isolates concurrent callers", async () => {
    const lane = await workerProcess(() => {}, { delay: 0, durable: false }, "ts");
    const pool = new LanePool({
      maxWorkers: 2,
      timeoutMs: 30000,
      durable: false,
      backend: "ts",
      canUsePython: () => false,
    });
    try {
      const calls = [zoneRequest("first", "UTC"), zoneRequest("second", "Pacific/Auckland")];
      await Promise.all(
        calls.map(async ({ req, vars, frame }) => {
          if (backend === "MCP") return transportSend(30000, vars)(req);
          return backend === "pool" ? pool.dispatch(frame, req) : lane.dispatch(frame, false);
        }),
      );
      for (const c of calls) c.verify();
    } finally {
      lane.close();
      await pool.close();
    }
  });
