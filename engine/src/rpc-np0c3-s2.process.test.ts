import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

const cli = new URL("./cli.ts", import.meta.url).pathname;

function treeHash(root: string): string {
  const entries: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const sub = rel === "" ? name : `${rel}/${name}`;
      const info = statSync(full);
      if (info.isDirectory()) {
        entries.push(`D:${sub}`);
        walk(full, sub);
      } else {
        const digest = createHash("sha256").update(readFileSync(full)).digest("hex");
        entries.push(`F:${sub}:${digest}`);
      }
    }
  };
  walk(root, "");
  return entries.join("\n");
}

function makeBox(
  t: test.TestContext,
  assetsContent = "preferences:\n  runtime:\n    durability: off\n",
) {
  const root = mkdtempSync(join(tmpdir(), "np0c3-s2-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cwd = join(root, "cwd");
  const bin = join(root, "bin");
  const runtime = join(root, "run");
  const pyTrace = join(root, "py-spawns");
  mkdirSync(join(home, ".config", "agent-orchestration"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const assets = join(home, ".config", "agent-orchestration", "assets.yaml");
  writeFileSync(assets, assetsContent);
  writeFileSync(pyTrace, "");
  writeFileSync(join(bin, "python3"), `#!/bin/sh\necho "PY:$*" >> "${pyTrace}"\nexit 99\n`, {
    mode: 0o755,
  });
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin,
    LANG: "C.UTF-8",
    XDG_RUNTIME_DIR: runtime,
    AGENT_ORCHESTRATION_ASSETS: assets,
  };
  return {
    root,
    home,
    cwd,
    bin,
    runtime,
    assets,
    env,
    pySpawns: () => readFileSync(pyTrace, "utf8"),
  };
}

function runWorker(
  box: ReturnType<typeof makeBox>,
  input: string,
  extraEnv: NodeJS.ProcessEnv = {},
  pipe = false,
) {
  const args = pipe ? [cli, "--rpc-worker", "--pipe"] : [cli, "--rpc-worker"];
  const res = spawnSync(process.execPath, args, {
    cwd: box.cwd,
    env: { ...box.env, ...extraEnv },
    input,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(res.error);
  return res;
}

const severityReq = (id: number | string = 1) => ({
  jsonrpc: "2.0",
  method: "query",
  id,
  params: { command: "severity", argv: [] },
});

const logReq = (id: number | undefined, key?: string) => ({
  jsonrpc: "2.0",
  method: "mutate",
  ...(id === undefined ? {} : { id }),
  params: {
    command: "log",
    argv: [
      "--event",
      "friction",
      "--ref",
      "item-7",
      "--note",
      "np0c3 check",
      "--repo",
      "orchard",
      ...(key === undefined ? [] : ["--idempotency-key", key]),
    ],
  },
});

const snapshotReq = (out: string, id?: number) => ({
  jsonrpc: "2.0",
  method: "mutate",
  ...(id === undefined ? {} : { id }),
  params: { command: "snapshot", argv: ["--from", "t3", "page.json", "--out", out] },
});

function ctxFrame(
  box: ReturnType<typeof makeBox>,
  payload: unknown,
  envExtra: NodeJS.ProcessEnv = {},
) {
  const ctx = JSON.stringify({ cwd: box.cwd, env: { ...box.env, ...envExtra }, umask: 0o077 });
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return `${ctx}\t${body}\n`;
}

function assertRefused(stdout: string, expectedId: unknown, snippet?: string) {
  const parsed = JSON.parse(stdout) as {
    jsonrpc: string;
    id: unknown;
    error?: { code: number; message: string };
  };
  assert.equal(parsed.jsonrpc, "2.0");
  assert.equal(parsed.id, expectedId);
  assert.ok(parsed.error !== undefined, stdout);
  assert.equal(parsed.error.code, -32000);
  assert.ok(parsed.error.message.includes("error:"), parsed.error.message);
  assert.ok(parsed.error.message.includes("action:"), parsed.error.message);
  if (snippet !== undefined)
    assert.ok(parsed.error.message.includes(snippet), parsed.error.message);
}

void test("mixed batch with a deferred step refuses whole batch before effects when AO_ALLOW_PYTHON=0", (t) => {
  const box = makeBox(t);
  writeFileSync(join(box.cwd, "page.json"), '{"threads":[],"next":null}');
  const before = treeHash(box.home);
  const res = runWorker(
    box,
    ctxFrame(
      box,
      [
        snapshotReq("never", 1),
        {
          jsonrpc: "2.0",
          method: "mutate",
          id: 2,
          params: { command: "check", argv: ["--available", "x:y"] },
        },
      ],
      { AO_ALLOW_PYTHON: "0" },
    ),
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(box.pySpawns(), "");
  assert.equal(existsSync(join(box.cwd, "never")), false);
  assert.equal(treeHash(box.home), before);
  const replies = JSON.parse(res.stdout) as {
    id: number;
    error: { code: number; message: string };
  }[];
  assert.equal(replies.length, 2);
  for (const [i, r] of replies.entries()) {
    assert.equal(r.id, i + 1);
    assert.equal(r.error.code, -32000);
    assert.ok(r.error.message.includes("error:"));
    assert.ok(r.error.message.includes("action:"));
  }
});

void test("mixed batch with a deferred keyed item refuses before snapshot writes or creates .idempotency/", (t) => {
  const box = makeBox(t);
  writeFileSync(join(box.cwd, "page.json"), '{"threads":[],"next":null}');
  const before = treeHash(box.home);
  const res = runWorker(
    box,
    ctxFrame(
      box,
      [
        snapshotReq("never-item", 10),
        {
          jsonrpc: "2.0",
          method: "mutate",
          id: 11,
          params: {
            command: "item",
            argv: ["missing-plan", "item-1", "--state", "done", "--idempotency-key", "k-item-1"],
          },
        },
      ],
      { AO_ALLOW_PYTHON: "0" },
    ),
  );
  assert.equal(res.status, 0, res.stderr);
  assert.equal(box.pySpawns(), "");
  assert.equal(existsSync(join(box.cwd, "never-item")), false);
  assert.equal(existsSync(join(box.home, ".config", "agent-orchestration", ".idempotency")), false);
  assert.equal(treeHash(box.home), before);
});

void test("all-notification deferred batch under AO_ALLOW_PYTHON=0 emits empty reply and zero writes", (t) => {
  const box = makeBox(t);
  const before = treeHash(box.home);
  const res = runWorker(
    box,
    ctxFrame(
      box,
      [
        { jsonrpc: "2.0", method: "query", params: { command: "surface", argv: ["--unknown"] } },
        { jsonrpc: "2.0", method: "query", params: { command: "severity" } },
      ],
      { AO_ALLOW_PYTHON: "0" },
    ),
  );
  assert.equal(res.status, 0);
  assert.equal(res.stdout, "\n");
  assert.equal(box.pySpawns(), "");
  assert.equal(treeHash(box.home), before);
});

void test("all-ported mixed batch runs in TS with AO_ALLOW_PYTHON=0 and zero Python spawns", (t) => {
  const box = makeBox(t);
  const res = runWorker(
    box,
    ctxFrame(box, [logReq(undefined), severityReq("q2")], { AO_ALLOW_PYTHON: "0" }),
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(box.pySpawns(), "");
  const replies = JSON.parse(res.stdout) as { id: string; result?: { status: number } }[];
  const [first] = replies;
  assert.equal(replies.length, 1);
  assert.ok(first !== undefined);
  assert.equal(first.id, "q2");
  assert.equal(first.result?.status, 0);
  const ledger = join(box.home, ".config", "agent-orchestration", "ledger.jsonl");
  assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 1);
});

void test("duplicate keyed mutations in one batch execute once and replay the receipt", (t) => {
  if (!existsSync("/usr/bin/flock")) return;
  const box = makeBox(t);
  const flockBin = join(box.root, "flock-bin");
  mkdirSync(flockBin);
  symlinkSync("/usr/bin/flock", join(flockBin, "flock"));
  symlinkSync("/bin/mv", join(flockBin, "mv"));
  const res = runWorker(
    box,
    ctxFrame(box, [logReq(1, "same-key-1"), logReq(2, "same-key-1")], {
      AO_ALLOW_PYTHON: "0",
      PATH: `${box.bin}:${flockBin}`,
    }),
  );
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.equal(box.pySpawns(), "");
  const replies = JSON.parse(res.stdout) as {
    id: number;
    result?: { status: number };
    error?: unknown;
  }[];
  assert.equal(replies.length, 2);
  assert.equal(replies[0]?.result?.status, 0, res.stdout);
  assert.equal(replies[1]?.result?.status, 0, res.stdout);
  const ledger = join(box.home, ".config", "agent-orchestration", "ledger.jsonl");
  assert.equal(readFileSync(ledger, "utf8").trim().split("\n").length, 1);
});

void test("rpc-worker honors AO_ALLOW_PYTHON=0 from worker env and caller context env, including RangeError", (t) => {
  const box = makeBox(t);
  const deferredItem = {
    jsonrpc: "2.0",
    id: 7,
    method: "mutate",
    params: {
      command: "item",
      argv: ["missing", "item-7", "--state", "done", "--idempotency-key", "w-key-1"],
    },
  };
  const before = treeHash(box.home);

  // 1. Caller context sets AO_ALLOW_PYTHON=0 while worker env does not.
  const res1 = runWorker(box, ctxFrame(box, deferredItem, { AO_ALLOW_PYTHON: "0" }));
  assert.equal(res1.status, 0);
  assertRefused(res1.stdout, 7);
  assert.equal(treeHash(box.home), before);

  // 2. Worker env sets AO_ALLOW_PYTHON=0 while caller context omits it.
  const res2 = runWorker(box, ctxFrame(box, deferredItem), { AO_ALLOW_PYTHON: "0" });
  assert.equal(res2.status, 0);
  assertRefused(res2.stdout, 7);
  assert.equal(treeHash(box.home), before);

  // 3. Deeply nested JSON triggers RangeError -> refuses instead of defer sentinel.
  const deep = "[".repeat(20_000) + "]".repeat(20_000);
  const res3 = runWorker(box, ctxFrame(box, deep, { AO_ALLOW_PYTHON: "0" }));
  assert.equal(res3.status, 0);
  assertRefused(res3.stdout, null, "parser range");
  assert.equal(treeHash(box.home), before);
});

const surfaceDefer = (id: number) => ({
  jsonrpc: "2.0",
  method: "query",
  id,
  params: { command: "surface", argv: ["--unknown"] },
});

void test("a query-only batch with a deferred step is refused whole, not answered in part", (t) => {
  const box = makeBox(t);
  const res = runWorker(
    box,
    ctxFrame(box, [severityReq(1), surfaceDefer(2)], { AO_ALLOW_PYTHON: "0" }),
  );
  const replies = JSON.parse(res.stdout) as { id: number; error?: { code: number } }[];
  assert.deepEqual(
    replies.map((reply) => [reply.id, reply.error?.code]),
    [
      [1, -32000],
      [2, -32000],
    ],
  );
});

void test("a step that defers only after an earlier commit never hands the batch to Python", (t) => {
  for (const extra of [{}, { AO_ALLOW_PYTHON: "0" }]) {
    const box = makeBox(t);
    writeFileSync(join(box.cwd, "page.json"), '{"threads":[],"next":null}');
    // The first snapshot replaces the assets file, and the second cannot read that form.
    const res = runWorker(
      box,
      ctxFrame(box, [snapshotReq(box.assets, 1), snapshotReq("second", 2)], extra),
    );
    const replies = JSON.parse(res.stdout) as {
      id: number;
      result?: { status: number };
      error?: { code: number; data?: string };
    }[];
    assert.equal(replies[0]?.result?.status, 0, res.stdout);
    assert.equal(replies[1]?.error?.code, -32603, res.stdout);
    assert.ok(res.stdout.includes("check history before retrying"), res.stdout);
    assert.equal(existsSync(join(box.cwd, "second")), false);
  }
});

void test("a request beyond the parser range still defers when Python is allowed", (t) => {
  const box = makeBox(t);
  const res = runWorker(box, ctxFrame(box, "[".repeat(20_000) + "]".repeat(20_000)));
  assert.equal(res.stdout, '{"status":"defer"}\n');
});

void test("a keyed step that cannot run in TS blocks the batch before its first write", (t) => {
  const key = "blocked-key";
  const config = (box: ReturnType<typeof makeBox>) => join(box.home, ".config/agent-orchestration");
  const cases: ((box: ReturnType<typeof makeBox>) => void)[] = [
    (box) => mkdirSync(join(config(box), "ledger.jsonl")),
    (box) => {
      const store = join(config(box), ".idempotency");
      const name = createHash("sha256").update(key).digest("hex");
      mkdirSync(store, { mode: 0o700 });
      writeFileSync(join(store, `${name}.json`), "{truncated", { mode: 0o600 });
    },
  ];
  for (const prepare of cases) {
    const box = makeBox(t);
    writeFileSync(join(box.cwd, "page.json"), '{"threads":[],"next":null}');
    prepare(box);
    const before = treeHash(box.home);
    const batch = [snapshotReq("never", 1), logReq(2, key)];
    assert.equal(runWorker(box, ctxFrame(box, batch)).stdout, '{"status":"defer"}\n');
    const res = runWorker(box, ctxFrame(box, batch, { AO_ALLOW_PYTHON: "0" }));
    const replies = JSON.parse(res.stdout) as { error?: { code: number } }[];
    assert.deepEqual(
      replies.map((reply) => reply.error?.code),
      [-32000, -32000],
    );
    assert.equal(existsSync(join(box.cwd, "never")), false);
    assert.equal(treeHash(box.home), before);
  }
});
