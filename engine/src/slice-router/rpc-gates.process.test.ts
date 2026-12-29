import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

import {
  appendRow,
  cleanRow,
  makeRepoFixture,
} from "../commands/landing/node-compositor-fixture.test.ts";
import { workerProcess } from "../daemon-worker.ts";
import { transportSend } from "../mcp/proxy.ts";
import { defaultRunner } from "../pipe/step-runner.ts";

const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
const cwd = process.cwd();
process.chdir(fx.repo);
after(() => {
  process.chdir(cwd);
  rmSync(fx.dir, { recursive: true, force: true });
});
const state = join(fx.dir, "state");
const ledger = join(state, "ledger.jsonl");
const store = join(state, ".idempotency");
const stub = join(fx.dir, "stub");
mkdirSync(stub);
for (const tool of ["python3", "gh"])
  writeFileSync(join(stub, tool), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
const assets = `preferences:
  review: {cross_family_high_risk: false}
providers:
  - {id: codex, plan: Fixture, policy: spend-first, status: ok}
`;
beforeEach(() => {
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state);
  writeFileSync(fx.assets, assets);
  writeFileSync(ledger, "");
});
const env = {
  ...fx.env,
  TZ: process.env.TZ,
  LANG: "C.UTF-8",
  AO_ENGINE: "ts",
  AGENT_ORCHESTRATION_ASSETS: fx.assets,
  PATH: stub + ":" + fx.env.PATH,
};
const context = { cwd: fx.repo, env, umask: 63 };
const cli = join(import.meta.dirname, "../cli.ts");
const bridge = join(import.meta.dirname, "../../bridge.py");
const gates = {
  select: [
    "--available",
    "codex:gpt-6-2-sol",
    "--role",
    "implementer",
    "--complexity",
    "standard",
    "--risk",
    "low",
    "--ref",
    "beds",
    "--run-id",
    "auto",
  ],
  "dispatch-check": ["--ref", "beds", "--expected", "codex:gpt-6-2-sol@low,default"],
  "review-round": ["--self", "--ref", "beds", "--run-id", "round-a"],
  "land-check": [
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
  ],
};
const request = (command: string, argv: string[], key = "sample") => ({
  jsonrpc: "2.0",
  id: 1,
  method: "mutate",
  params: { command, argv: [...argv, "--idempotency-key", key] },
});
type Request = ReturnType<typeof request>;
function child(req: Request, python: boolean) {
  const done = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-IB", bridge] : [cli, "--rpc-worker"],
    {
      input: (python ? "" : "null\t") + JSON.stringify(req) + "\n",
      encoding: "utf8",
      timeout: 30000,
      env: python ? { ...env, PATH: fx.env.PATH, AO_ENGINE: "python" } : env,
    },
  );
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout) as unknown;
}
async function rpc(req: Request, extra = {}) {
  const worker = await workerProcess(() => {}, { delay: 0, durable: false }, "ts");
  try {
    const caller = { ...context, env: { ...env, ...extra } };
    const reply = await worker.dispatch(JSON.stringify(caller) + "\t" + JSON.stringify(req), false);
    return reply === undefined ? undefined : (JSON.parse(reply) as unknown);
  } finally {
    worker.close();
  }
}
function pipe(req: Request, python = false) {
  return defaultRunner(
    [req.params.command, ...req.params.argv],
    python ? { ...env, PATH: fx.env.PATH, AO_ENGINE: "python" } : env,
    30000,
    python ? "python" : "ts",
  );
}
function dispatchArgs() {
  const pick = spawnSync("python3", ["-IB", bridge, "--cli", "select", ...gates.select], {
    env: { ...env, PATH: fx.env.PATH, AO_ENGINE: "python" },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(pick.status, 0, pick.stdout + pick.stderr);
  const selection = pick.stdout.split("--selection ")[1]?.split(" ")[0] ?? "";
  const rows = read(ledger)
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const row = rows.find((item) => item.event === "select-receipt");
  const [provider = "", model = "", effort = ""] = String(row?.rung).replace("@", ":").split(":");
  return [
    "--ref",
    "beds",
    "--selection",
    selection,
    "--provider",
    provider,
    "--model",
    model,
    "--effort",
    effort,
    "--service-tier",
    String(row?.service_tier),
    "--worker-run",
    "worker-1",
  ];
}
const read = (path: string) => readFileSync(path, "utf8");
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
      assert.deepEqual(await rpc(conflict), child(conflict, true));
      assert.deepEqual(pipe(conflict), pipe(conflict, true));
      assert.deepEqual([read(path), read(ledger)], saved);
    });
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

void test("SIGKILL at RPC reservation leaves the key blocked on every transport", async () => {
  const req = request("review-round", gates["review-round"]);
  const path = join(
    store,
    Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from("sample"))).toString("hex") +
      ".json",
  );
  const preload = new URL("../../tooling/tests/rpc-key-preload.ts", import.meta.url).href;
  const worker = spawn(process.execPath, ["--import", preload, cli, "--rpc-worker"], {
    env: { ...env, TEST_RECEIPT: path, TEST_PHASE: "before" },
    timeout: 30000,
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
  assert.equal(read(ledger), "");
});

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
  if (existsSync(store))
    assert.deepEqual(
      readdirSync(store).filter((name) => name.endsWith(".json")),
      [],
    );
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

for (const command of ["review-round", "land-check"] as const)
  void test(command + " checks the caller time zone before reserving a key", async (t) => {
    const original = process.env.TZ;
    t.after(() => {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    });
    const req = request(command, gates[command]);
    process.env.TZ = "UTC";
    assert.equal(await rpc(req, { TZ: "Pacific/Auckland" }), undefined);
    assert.equal(
      await rpc(request(command, [...gates[command], "--now="]), { TZ: "Pacific/Auckland" }),
      undefined,
    );
    assert.equal(await rpc(req, { TZ: undefined }), undefined);
    delete process.env.TZ;
    assert.equal(await rpc(req, { TZ: "UTC" }), undefined);
    assert.equal(existsSync(store), false);
    assert.equal(read(ledger), "");
    process.env.TZ = "UTC";
    const answer = await rpc(req, { TZ: "UTC" });
    assert.notEqual(answer, undefined);
    assert.deepEqual(answer, child(req, true));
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

const explicitNow = "2026-12-29T16:37:19+13:00";
void test("review-round uses an explicit timestamp across time zones", async () => {
  const req = request("review-round", [...gates["review-round"], "--now", explicitNow]);
  const answer = await rpc(req, { TZ: process.env.TZ === "UTC" ? "Pacific/Auckland" : "UTC" });
  assert.notEqual(answer, undefined);
  assert.deepEqual(answer, child(req, true));
});

for (const TZ of ["Pacific/Auckland", "UTC"])
  void test(
    "land-check leaves a naive reset to Python for an explicit offset from " + TZ,
    async (t) => {
      const original = process.env.TZ;
      t.after(() => {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
      });
      process.env.TZ = "UTC";
      const ref = approveLanding();
      writeFileSync(
        fx.assets,
        `preferences:
  review: {cross_family_high_risk: false}
providers:
  - id: antigravity
    status: ok
    probe: {kind: antigravity}
    groups:
      - name: Gemini Models
        models: [gemini-4-neon, gemini-4-hydrogen]
        status: exhausted
        window: 7d
        resets_at: 2026-12-29T17:00:00
followups:
  - {kind: preferred-review, ref: "${ref}", needs: "!anthropic/T4"}
`,
      );
      const args = gates["land-check"].map((arg) => (arg === "low" ? "high" : arg));
      const req = request("land-check", [
        ...args,
        "--available",
        "antigravity:gemini-4-neon",
        "--now",
        explicitNow,
      ]);
      const before = read(ledger);
      assert.equal(await rpc(req, { TZ }), undefined);
      assert.equal(existsSync(store), false);
      assert.equal(read(ledger), before);
      const pythonEnv = { ...env, TZ, PATH: fx.env.PATH, AO_ENGINE: "python" };
      const oracle = spawnSync(
        "python3",
        ["-IB", bridge, "--cli", "land-check", ...req.params.argv],
        { env: pythonEnv, encoding: "utf8", timeout: 30000 },
      );
      assert.equal(oracle.status, 3, oracle.stdout + oracle.stderr);
      assert.ok(
        oracle.stdout.includes("hold landing until 2026-12-29T17:02:00+13:00"),
        oracle.stdout,
      );
      rmSync(store, { recursive: true, force: true });
      writeFileSync(ledger, before);
      if (TZ === "Pacific/Auckland") {
        const direct = spawnSync(process.execPath, [cli, "land-check", ...req.params.argv], {
          env: { ...env, TZ },
          encoding: "utf8",
          timeout: 30000,
        });
        assert.equal(direct.status, 3, direct.stdout + direct.stderr);
        assert.equal(direct.stdout, oracle.stdout);
        rmSync(store, { recursive: true, force: true });
        writeFileSync(ledger, before);
      }
      const result = spawnSync(process.execPath, [cli, "--rpc"], {
        env: { ...pythonEnv, AO_ENGINE: "ts" },
        input: JSON.stringify(req),
        encoding: "utf8",
        timeout: 30000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.partialDeepStrictEqual(JSON.parse(result.stdout) as unknown, {
        result: { status: 3, stdout: oracle.stdout },
      });
    },
  );

// The persistent worker and its caller need not share either a directory or a time zone.
function framed(req: Request, workerTZ: string, TZ: string, python = false) {
  const dir = join(state, "worker");
  mkdirSync(dir, { recursive: true });
  const caller = {
    ...context,
    env: { ...env, TZ, ...(python ? { PATH: fx.env.PATH, AO_ENGINE: "python" } : {}) },
  };
  const result = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-IB", bridge, "--serve"] : [cli, "--rpc-worker"],
    {
      cwd: dir,
      env: { ...env, TZ: workerTZ, PATH: fx.env.PATH },
      timeout: 30000,
      encoding: "utf8",
      input: JSON.stringify(caller) + "\t" + JSON.stringify(req) + "\n",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(dir), []);
  return JSON.parse(result.stdout) as unknown;
}

for (const [worker, caller, status] of [
  ["Pacific/Auckland", "UTC", 4],
  ["UTC", "Pacific/Auckland", 0],
] as const)
  void test("select leaves naive exhaustion to the caller in " + caller, () => {
    const reset = new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 19);
    writeFileSync(
      fx.assets,
      assets.replace("status: ok", "status: exhausted, resets_at: " + reset),
    );
    const req = request("select", gates.select.slice(0, -4));
    assert.deepEqual(framed(req, worker, caller), { status: "defer" });
    assert.equal(existsSync(store), false);
    assert.equal(read(ledger), "");
    assert.partialDeepStrictEqual(framed(req, worker, caller, true), { result: { status } });
  });

void test("dispatch-check defers across time zones before taking the key lock", () => {
  const req = request("dispatch-check", dispatchArgs());
  const before = read(ledger);
  assert.deepEqual(framed(req, "Pacific/Auckland", "UTC"), { status: "defer" });
  assert.equal(existsSync(store), false);
  assert.equal(read(ledger), before);
  assert.partialDeepStrictEqual(framed(req, "Pacific/Auckland", "UTC", true), {
    result: { status: 0 },
  });
});

for (const flag of ["--ledger", "--assets"])
  void test("review-round leaves relative " + flag + " in another cwd to Python", () => {
    const file = flag === "--ledger" ? "round.jsonl" : "round.yaml";
    const target = join(fx.repo, flag === "--ledger" ? file : "ledger.jsonl");
    writeFileSync(target, "");
    if (flag === "--assets") writeFileSync(join(fx.repo, file), assets);
    const req = request("review-round", [...gates["review-round"], flag, file]);
    assert.deepEqual(framed(req, "UTC", "UTC"), { status: "defer" });
    assert.equal(read(target), "");
    assert.equal(existsSync(store), false);
    assert.equal(existsSync(join(fx.repo, ".idempotency")), false);
    assert.partialDeepStrictEqual(framed(req, "UTC", "UTC", true), { result: { status: 0 } });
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
  const before = read(target);
  const req = round("third");
  assert.deepEqual(framed(req, "UTC", "UTC"), { status: "defer" });
  assert.equal(read(target), before);
  const reply = JSON.stringify(framed(req, "UTC", "UTC", true));
  assert.ok(reply.includes("2/2") && reply.includes("stop self-review"), reply);
});
