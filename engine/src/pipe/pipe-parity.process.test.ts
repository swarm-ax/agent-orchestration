import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { executeRpc } from "../rpc-executor.ts";
import { executeBatch, executePipe } from "./executor.ts";
import { cliEntry, pipeFixture as fixture } from "./pipe-parity-fixture.fixture.ts";

const nativeWorker =
  "--import=" + new URL("../../tooling/tests/native-keyed-worker.ts", import.meta.url).href;
const INVALID_KEY =
  "action: pass a 1–128 character --idempotency-key using letters, digits, '.', '_', ':' or '-'\n";
const CONFLICT =
  "action: reuse the original command and arguments for this key or pass a new --idempotency-key\n";
const INTERRUPTED =
  "action: inspect the interrupted mutation and its receipt before retrying with a fresh key\n";
const RETENTION =
  "action: set AO_IDEMPOTENCY_RETENTION_DAYS to a positive whole number of days and retry\n";

const logStep = {
  id: "save",
  operation: "log",
  args: { event: "friction", ref: "demo", note: "first", repo: "orchard" },
};

void test("--json: board and history --models return raw JSON bytes from TS worker without Python", (t) => {
  const { home, env, pySpawns, workerSpawns, resetTraces } = fixture(t);
  const prevCwd = process.cwd();
  process.chdir(home);
  t.after(() => process.chdir(prevCwd));

  const board = executePipe(
    { steps: [{ id: "b", operation: "board", args: { json: true } }] },
    { env },
  );
  assert.equal(board.exitCode, 0);
  const bStep = board.steps[0];
  assert.equal(bStep?.status, "completed");
  assert.ok(bStep.stdout.endsWith("\n"));
  const bParsed = JSON.parse(bStep.stdout) as {
    schema: number;
    ok: boolean;
    decision: { kind: string; code: number };
  };
  assert.equal(bParsed.schema, 1);
  assert.equal(bParsed.ok, true);
  assert.equal(bParsed.decision.kind, "ok");
  assert.equal(bParsed.decision.code, 0);
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);

  resetTraces();
  const hist = executePipe(
    { steps: [{ id: "h", operation: "history", args: { models: true, json: true } }] },
    { env },
  );
  assert.equal(hist.exitCode, 0);
  const hStep = hist.steps[0];
  assert.equal(hStep?.status, "completed");
  assert.ok(hStep.stdout.endsWith("\n"));
  const hParsed = JSON.parse(hStep.stdout) as {
    schema: number;
    global_e_value: number;
    strata: unknown[];
  };
  assert.equal(hParsed.schema, 1);
  assert.equal(hParsed.global_e_value, 1);
  assert.deepEqual(hParsed.strata, []);
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);
});

void test("--json: item returns raw JSON bytes in pipe mode while non-pipe RPC keeps parsed output", (t) => {
  const { home, env, pySpawns, workerSpawns } = fixture(t);
  const prevCwd = process.cwd();
  process.chdir(home);
  t.after(() => process.chdir(prevCwd));
  const plan = join(home, "harvest.md");
  writeFileSync(
    plan,
    [
      "# Plan",
      "",
      "## Current state",
      "Owner thread: t-1",
      "",
      "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| item-1 | Water | pending | #1 | no |  |  |  |  |",
      "",
      "## History",
      "- x",
      "",
    ].join("\n"),
  );
  const res = executePipe(
    {
      steps: [
        {
          id: "upd",
          operation: "item",
          args: {
            argv: [plan, "item-1", "--note", "second", "--json", "--now", "2026-12-30T10:00:00Z"],
          },
        },
      ],
    },
    { env },
  );
  assert.equal(res.exitCode, 0);
  const step = res.steps[0];
  assert.equal(step?.status, "completed");
  assert.equal(
    step.stdout,
    '{"schema":1,"ok":true,"decision":{"kind":"action","code":0,"summary":"none","next":"none"},"warnings":[],"data":{"id":"item-1","title":"Water","state":"pending","threads":[]},"truncated":false,"next_cursor":null}\n',
  );
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);

  // Public RPC (pipe=false) still returns parsed `output` without raw `stdout`.
  const rawReq = Buffer.from(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "query",
      params: { command: "history", argv: ["--models", "--json"] },
    }),
  );
  const rpcReply = executeRpc(rawReq, { cwd: home, env, umask: 0o022 }, undefined, false);
  assert.ok(rpcReply !== undefined && rpcReply !== "");
  const rpcJson = JSON.parse(rpcReply) as { result: Record<string, unknown> };
  assert.ok("output" in rpcJson.result);
  assert.equal("stdout" in rpcJson.result, false);
});

void test("--json: counterexamples history --json, board --nudge --json and severity --json defer cleanly", (t) => {
  const { env, pySpawns, workerSpawns, resetTraces } = fixture(t);
  const allowEnv = { ...env, AO_ALLOW_PYTHON: undefined };
  for (const [id, operation, args] of [
    ["h", "history", { json: true }],
    ["b", "board", { nudge: true, json: true }],
    ["s", "severity", { json: true }],
  ] as const) {
    resetTraces();
    const res = executePipe({ steps: [{ id, operation, args }] }, { env: allowEnv });
    assert.equal(res.exitCode, 99, operation);
    assert.equal(workerSpawns(), 1, operation);
    assert.ok(pySpawns().includes(operation), operation);
  }
});

void test("generated key: stable per step and per for_each iteration, invalid key fails without mkdir or Python", (t) => {
  const { home, env, pySpawns, workerSpawns, resetTraces } = fixture(t, {
    workerImport: nativeWorker,
    assetsYaml: "providers: {}\n",
  });

  // Stable generated key across replay.
  const spec = { steps: [logStep] };
  const first = executePipe(spec, { env, idempotencyKey: "gen" });
  assert.equal(first.exitCode, 0);
  const hash = createHash("sha256").update("gen:save").digest("hex");
  const receiptPath = join(home, ".idempotency", hash + ".json");
  assert.equal(existsSync(receiptPath), true);
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);

  resetTraces();
  const second = executePipe(spec, { env, idempotencyKey: "gen" });
  assert.deepEqual(second, first);
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);

  // Per-iteration key for for_each.
  resetTraces();
  const loopSpec = {
    steps: [
      {
        id: "each",
        operation: "log",
        args: { event: "friction", ref: "demo", note: "$item", repo: "orchard" },
        for_each: { items: ["alpha", "beta"], maxIterations: 4 },
      },
    ],
  };
  const loop = executePipe(loopSpec, { env, idempotencyKey: "loop" });
  assert.equal(loop.exitCode, 0);
  assert.equal(
    existsSync(
      join(
        home,
        ".idempotency",
        createHash("sha256").update("loop:each:0").digest("hex") + ".json",
      ),
    ),
    true,
  );
  assert.equal(
    existsSync(
      join(
        home,
        ".idempotency",
        createHash("sha256").update("loop:each:1").digest("hex") + ".json",
      ),
    ),
    true,
  );
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 2);

  // Invalid generated key fails before mkdir/lock (Rule #3000) in a fresh home.
  const fresh = fixture(t, { workerImport: nativeWorker, assetsYaml: "providers: {}\n" });
  const bad = executeBatch([{ ...logStep, idempotencyKey: "bad key" }], { env: fresh.env });
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.results[0]?.status, "failed");
  assert.equal(bad.results[0].stdout, INVALID_KEY);
  assert.equal(existsSync(join(fresh.home, ".idempotency")), false);
  assert.equal(fresh.pySpawns(), "");
  assert.equal(fresh.workerSpawns(), 1);
});

void test("explicit key: conflict, interrupted, retention, severity invalid key and item --help all run in TS worker", (t) => {
  const { home, env, pySpawns, workerSpawns, resetTraces } = fixture(t, {
    workerImport: nativeWorker,
    assetsYaml: "providers: {}\n",
  });

  // Run once, then test conflict.
  assert.equal(executePipe({ steps: [logStep] }, { env, idempotencyKey: "exp" }).exitCode, 0);
  resetTraces();
  const conflict = executePipe(
    { steps: [{ ...logStep, args: { ...logStep.args, note: "different" } }] },
    { env, idempotencyKey: "exp" },
  );
  assert.equal(conflict.exitCode, 1);
  assert.equal(conflict.steps[0]?.status, "failed");
  assert.equal(conflict.steps[0].stdout, CONFLICT);
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);

  // Interrupted receipt.
  const hash = createHash("sha256").update("exp:save").digest("hex");
  const receiptPath = join(home, ".idempotency", hash + ".json");
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as { result?: unknown };
  delete receipt.result;
  writeFileSync(receiptPath, JSON.stringify(receipt));
  resetTraces();
  const interrupted = executePipe({ steps: [logStep] }, { env, idempotencyKey: "exp" });
  assert.equal(interrupted.exitCode, 1);
  assert.equal(interrupted.steps[0]?.status, "failed");
  assert.equal(interrupted.steps[0].stdout, INTERRUPTED);
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);

  // Invalid retention (no new mkdir).
  const fresh = fixture(t, { workerImport: nativeWorker, assetsYaml: "providers: {}\n" });
  const retention = executePipe(
    { steps: [{ ...logStep, args: { ...logStep.args, argv: ["--idempotency-key", "demo"] } }] },
    { env: { ...fresh.env, AO_IDEMPOTENCY_RETENTION_DAYS: "invalid" } },
  );
  assert.equal(retention.exitCode, 1);
  assert.equal(retention.steps[0]?.status, "failed");
  assert.equal(retention.steps[0].stdout, RETENTION);
  assert.equal(existsSync(join(fresh.home, ".idempotency")), false);
  assert.equal(fresh.pySpawns(), "");
  assert.equal(fresh.workerSpawns(), 1);

  // Invalid key as sole flag on non-keyed command.
  resetTraces();
  const sev = executePipe(
    {
      steps: [{ id: "s", operation: "severity", args: { argv: ["--idempotency-key", "bad key"] } }],
    },
    { env },
  );
  assert.equal(sev.exitCode, 1);
  assert.equal(sev.steps[0]?.status, "failed");
  assert.equal(sev.steps[0].stdout, INVALID_KEY);
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);

  // item --help with explicit valid, invalid, or empty key.
  for (const argv of [
    ["--help", "--idempotency-key", "pipe-test"],
    ["--help", "--idempotency-key", "bad key"],
    ["--help", "--idempotency-key="],
    ["--help", "--idempotency-key"],
  ]) {
    resetTraces();
    const help = executePipe({ steps: [{ id: "h", operation: "item", args: { argv } }] }, { env });
    assert.equal(help.exitCode, 0, JSON.stringify(argv));
    assert.equal(help.steps[0]?.status, "completed");
    assert.ok(help.steps[0].stdout.startsWith("usage: orch.py item "));
    assert.equal(pySpawns(), "");
    assert.equal(workerSpawns(), 1);
  }
});

void test("explicit key counterexamples: ambiguous --note --help and log --note --idempotency-key defer", (t) => {
  const { env, pySpawns, workerSpawns, resetTraces } = fixture(t, {
    assetsYaml: "providers: {}\n",
  });
  const allowEnv = { ...env, AO_ALLOW_PYTHON: undefined };
  for (const [op, argv] of [
    ["item", ["--note", "--help", "--idempotency-key", "demo"]],
    ["log", ["--note", "--idempotency-key", "demo"]],
    ["item", ["--help", "--idempotency-key", "a", "--idempotency-key", "b"]],
  ] as const) {
    resetTraces();
    const res = executePipe(
      { steps: [{ id: "c", operation: op, args: { argv: [...argv] } }] },
      { env: allowEnv },
    );
    assert.equal(res.exitCode, 99, JSON.stringify([op, argv]));
    assert.equal(workerSpawns(), 1);
    assert.ok(pySpawns().includes(op));
  }
});

void test("snapshot empty-path: --out, --assets, --repo, --repo-dir (with and without key) run in TS worker", (t) => {
  const { home, env, pySpawns, workerSpawns, resetTraces } = fixture(t, {
    assetsYaml: "providers: {}\n",
  });
  for (const [flag, tail] of [
    ["--out", ["--out", ""]],
    ["--out", ["--out="]],
    ["--out", ["--out", "  "]],
    ["--assets", ["--assets", ""]],
    ["--repo", ["--repo", ""]],
    ["--repo-dir", ["--repo-dir", ""]],
    ["--out", ["--out", "", "--idempotency-key", "demo"]],
    ["--out", ["--out", "", "--idempotency-key", "bad key"]],
  ] as const) {
    resetTraces();
    const res = executePipe(
      {
        steps: [
          {
            id: "snap",
            operation: "snapshot",
            args: { argv: ["--from", "t3", "listing", ...tail] },
          },
        ],
      },
      { env },
    );
    assert.equal(res.exitCode, 1, JSON.stringify(tail));
    const step = res.steps[0];
    assert.equal(step?.status, "failed");
    assert.ok(
      step.stdout.startsWith(
        `error: ${flag} requires a non-empty path\nerror: 1 problem(s); action: supply a non-empty path to ${flag}; see `,
      ),
    );
    assert.equal(step.stderr, "");
    assert.equal(pySpawns(), "");
    assert.equal(workerSpawns(), 1);
  }

  // Counterexample: blank --assets alongside a pinned --assets file still honors the pin.
  const pinFile = join(home, "pin.yaml");
  writeFileSync(pinFile, "preferences:\n  runtime:\n    engine: python\n");
  resetTraces();
  const pinnedBlank = executePipe(
    {
      steps: [
        {
          id: "snap",
          operation: "snapshot",
          args: { argv: ["--from", "t3", "listing", "--assets", "", "--assets", pinFile] },
        },
      ],
    },
    { env },
  );
  assert.equal(pinnedBlank.exitCode, 1);
  assert.equal(pinnedBlank.steps[0]?.status, "failed");
  assert.ok(pinnedBlank.steps[0].stderr.startsWith("error: runtime configuration selects Python"));
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 0);

  // Counterexample: invalid --from before empty --out reports argparse choice error (exit 2).
  resetTraces();
  const badFrom = executePipe(
    {
      steps: [
        {
          id: "snap",
          operation: "snapshot",
          args: { argv: ["--from", "bad", "listing", "--out", ""] },
        },
      ],
    },
    { env },
  );
  assert.equal(badFrom.exitCode, 2);
  const badStep = badFrom.steps[0];
  assert.equal(badStep?.status, "failed");
  assert.equal(badStep.stdout, "");
  assert.ok(badStep.stderr.includes("invalid choice: 'bad'"));
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);
});

void test("F1/R2-F1: known option after --idempotency-key returns exit 2; ambiguous tokens defer untouched", (t) => {
  const { home, env, pySpawns, workerSpawns, resetTraces } = fixture(t, {
    assetsYaml: "providers: {}\n",
  });
  const pyEnv = { ...env, PATH: process.env.PATH, AO_ALLOW_PYTHON: undefined };
  // Known options of `item` after --idempotency-key produce argparse exit 2 in TS and stop pipe batch.
  for (const argv of [
    ["--idempotency-key", "--help"],
    ["--idempotency-key", "-h", "--help"],
    ["--idempotency-key", "--note", "--help"],
  ] as const) {
    const spec = { steps: [{ id: "bad", operation: "item", args: { argv: [...argv] } }] };
    const py = executePipe(spec, { env: pyEnv, backend: "python" });
    assert.equal(py.exitCode, 2, JSON.stringify(argv));
    assert.equal(py.steps[0]?.status, "failed");
    assert.equal(py.steps[0].stdout, "");
    assert.ok(py.steps[0].stderr.includes("argument --idempotency-key: expected one argument"));

    resetTraces();
    const ts = executePipe(spec, { env });
    assert.deepEqual(ts, py, JSON.stringify(argv));
    assert.equal(pySpawns(), "");
    assert.equal(workerSpawns(), 1);

    resetTraces();
    const input =
      [
        JSON.stringify({ id: "first", operation: "item", args: { argv: [...argv] } }),
        JSON.stringify({ id: "second", operation: "severity" }),
      ].join("\n") + "\n";
    const batch = spawnSync(process.execPath, [cliEntry, "pipe", "batch"], {
      cwd: home,
      env,
      input,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(batch.error);
    assert.equal(batch.status, 2, batch.stderr);
    const lines = batch.stdout
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as { id: string; status: string; exitCode?: number; stderr?: string },
      );
    assert.equal(lines[0]?.id, "first");
    assert.equal(lines[0].status, "failed");
    assert.equal(lines[0].exitCode, 2);
    assert.ok(
      (lines[0].stderr ?? "").includes("argument --idempotency-key: expected one argument"),
    );
    assert.equal(lines[1]?.id, "second");
    assert.equal(lines[1].status, "skipped");
    assert.equal(pySpawns(), "");
    assert.equal(workerSpawns(), 1);
  }

  // Ambiguous tokens defer cleanly: Python decides when allowed, AO_ALLOW_PYTHON=0 refuses with exit 1.
  for (const argv of [
    ["--idempotency-key", "-.2", "--help"],
    ["--idempotency-key", "-- x", "--help"],
    ["--idempotency-key", "-2abc", "--help"],
    ["--idempotency-key", "--bad", "--help"],
    ["--idempotency-key", "--", "--help"],
    ["--", "--idempotency-key", "--help"],
    ["--help", "--idempotency-key", "a", "--idempotency-key", "b"],
  ] as const) {
    const spec = { steps: [{ id: "amb", operation: "item", args: { argv: [...argv] } }] };
    const py = executePipe(spec, { env: pyEnv, backend: "python" });
    resetTraces();
    assert.deepEqual(executePipe(spec, { env: pyEnv }), py, JSON.stringify(argv));
    assert.equal(workerSpawns(), 1, JSON.stringify(argv));

    resetTraces();
    const input =
      [
        JSON.stringify({ id: "first", operation: "item", args: { argv: [...argv] } }),
        JSON.stringify({ id: "second", operation: "severity" }),
      ].join("\n") + "\n";
    const guarded = spawnSync(process.execPath, [cliEntry, "pipe", "batch"], {
      cwd: home,
      env,
      input,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(guarded.error);
    assert.equal(guarded.status, 1, JSON.stringify(argv));
    const lines = guarded.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; status: string; stderr?: string });
    assert.equal(lines[0]?.status, "failed");
    assert.ok((lines[0].stderr ?? "").includes("Do not reuse the pipe key"));
    assert.equal(lines[1]?.status, "skipped");
    assert.equal(pySpawns(), "");
  }
});

void test("F3: deferred keyed item leaves the whole tree unchanged without creating .idempotency lock", (t) => {
  const { home, env, pySpawns, workerSpawns } = fixture(t, { assetsYaml: "providers: {}\n" });
  const prevCwd = process.cwd();
  process.chdir(home);
  t.after(() => process.chdir(prevCwd));
  mkdirSync(join(home, "plans"));
  writeFileSync(
    join(home, "plans", "harvest.md"),
    [
      "# Plan",
      "",
      "## Current state",
      "Owner thread: t-1",
      "",
      "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| item-1 | Water | pending | #1 | no |  |  |  |  |",
      "",
      "## History",
      "- x",
      "",
    ].join("\n"),
  );
  const snapshot = (): string[] =>
    readdirSync(home, { recursive: true })
      .map((entry) => String(entry))
      .filter(
        (entry) =>
          !entry.startsWith("bin") && entry !== "python-spawns" && entry !== "worker-spawns",
      )
      .sort();
  const planBefore = readFileSync(join(home, "plans", "harvest.md"), "utf8");
  const before = snapshot();
  const res = executePipe(
    {
      steps: [
        {
          id: "s",
          operation: "item",
          args: {
            argv: [
              "harvest",
              "item-1",
              "--state",
              "in progress",
              "--note",
              "second",
              "--idempotency-key",
              "demo",
            ],
          },
        },
      ],
    },
    { env },
  );
  assert.equal(res.exitCode, 1);
  assert.equal(res.steps[0]?.status, "failed");
  assert.ok(res.steps[0].stderr.includes("Do not reuse the pipe key"));
  assert.deepEqual(snapshot(), before);
  assert.equal(existsSync(join(home, ".idempotency")), false);
  assert.equal(readFileSync(join(home, "plans", "harvest.md"), "utf8"), planBefore);
  assert.equal(pySpawns(), "");
  assert.equal(workerSpawns(), 1);
});
