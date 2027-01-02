import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { executeRpc } from "../rpc-executor.ts";
import { gateCall } from "./keyed-gates.ts";
import { rpcHandler } from "./rpc-gates.ts";
import { beforeEffects, effectCount, rehearse } from "./wrote.ts";

const DEFERRED = { status: 97, stdout: "", stderr: "" };
const cli = join(import.meta.dirname, "../cli.ts");
const bridge = join(import.meta.dirname, "../../bridge.py");
const NOW = "2027-01-02T00:00:00Z";
const ASSETS =
  "preferences: {}\nproviders:\n  - {id: codex, plan: Fixture, policy: spend-first, status: ok}\n";

const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "keyed-scope-")));
const repo = join(root, "repo");
const state = join(root, "state");
const stub = join(root, "stub");
const ledger = join(state, "ledger.jsonl");
const assets = join(state, "assets.yaml");
const store = join(state, ".idempotency");
const adapter = join(root, "adapter");
const adapterLog = join(root, "adapter.calls");
const live = join(root, "live.json");

mkdirSync(repo);
mkdirSync(stub);
writeFileSync(join(stub, "python3"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
writeFileSync(adapter, `#!/bin/sh\nread -r req\necho "$req" >> '${adapterLog}'\ncat '${live}'\n`, {
  mode: 0o755,
});

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (args: readonly string[]) =>
  execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" }).trim();

git(["init", "-q", "-b", "main"]);
writeFileSync(join(repo, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n");
writeFileSync(join(repo, "a.txt"), "one\n");
git(["add", "."]);
git(["commit", "-q", "-m", "base"]);
const base = git(["rev-parse", "HEAD"]);
writeFileSync(join(repo, "a.txt"), "one\ntwo\n");
git(["add", "."]);
git(["commit", "-q", "-m", "head"]);
const head = git(["rev-parse", "HEAD"]);

after(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  rmSync(state, { recursive: true, force: true });
  rmSync(adapterLog, { force: true });
  rmSync(join(root, "missing-dir"), { recursive: true, force: true });
  rmSync(join(root, "xdg"), { recursive: true, force: true });
  mkdirSync(state);
  writeFileSync(assets, ASSETS);
  writeFileSync(ledger, "");
  writeFileSync(
    live,
    JSON.stringify({
      repo: "github.com/org/demo",
      target: "github.com/org/demo#15",
      base,
      base_ref: "main",
      head,
      draft: false,
      merge_queue: false,
    }),
  );
  git(["checkout", "-q", "--", "a.txt"]);
});

const baseEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: root,
  AGENT_ORCHESTRATION_ASSETS: assets,
  LANG: "C.UTF-8",
  AO_HOST_ID: "host1",
  ...extra,
});
const keyed = (args: readonly string[], key = "k1"): string[] => [
  ...args,
  "--idempotency-key",
  key,
];
const plain = ["scope", "--base", base];
const receiptArgs = [
  "scope",
  "--base",
  base,
  "--head",
  head,
  ..."--ref item-1 --author codex:gpt-6-2-sol@medium --author-role implementer --now".split(" "),
  NOW,
];

function callCli(python: boolean, args: readonly string[], extra: Record<string, string> = {}) {
  const env = baseEnv({
    ...extra,
    AO_ENGINE: extra.AO_ENGINE ?? (python ? "python" : "ts"),
    PATH: `${python ? "" : `${stub}:`}${process.env.PATH ?? ""}`,
  });
  const res = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-IB", bridge, "--cli", ...args] : [cli, ...args],
    { cwd: repo, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.ifError(res.error);
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function callRpc(
  python: boolean,
  req: unknown,
  extra: Record<string, string> = {},
  pipe = false,
): string | undefined {
  const env = baseEnv({ ...extra, AO_ENGINE: extra.AO_ENGINE ?? (python ? "python" : "ts") });
  const raw = Buffer.from(JSON.stringify(req));
  if (python) {
    const res = spawnSync("python3", ["-IB", bridge], {
      input: raw,
      cwd: repo,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  }
  return executeRpc(raw, { cwd: repo, env, umask: 0o077 }, {}, pipe);
}

const rows = () =>
  readFileSync(ledger, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

const receiptFile = () => {
  const name = readdirSync(store).find((file) => file.endsWith(".json"));
  assert.ok(name !== undefined, "expected one receipt file");
  return join(store, name);
};
const readReceipt = () =>
  JSON.parse(readFileSync(receiptFile(), "utf8")) as {
    fingerprint: string;
    ledger: string;
    result?: { status: number; stdout: string; stderr: string };
    streams?: string[];
    files?: { path: string; transient: boolean }[];
  };

const tree = (dir = root) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => !name.includes(".git/") && name !== ".git")
    .sort()
    .map((name) => {
      const full = join(dir, name);
      const info = lstatSync(full);
      return [name, info.ino, info.isFile() ? readFileSync(full, "utf8") : ""];
    });

void test("C1/C2/C6: keyed scope first call and cross-engine replay match Python on all 5 shapes", () => {
  const shapes: [string, readonly string[], boolean][] = [
    ["plain", plain, false],
    ["receipt", receiptArgs, true],
    [
      "expect+repo",
      ["scope", "--base", base, "--repo", ".", "--expect", "a.txt", "--max-files", "5"],
      false,
    ],
    [
      "clean-url",
      receiptArgs.map((arg) => (arg === "item-1" ? "https://github.com/org/demo/pull/15" : arg)),
      true,
    ],
    [
      "task",
      [
        "scope",
        "--base",
        base,
        "--task",
        "implementation",
        "--role",
        "orchestrator",
        "--risk",
        "low",
      ],
      false,
    ],
  ];
  for (const [label, args, writesLedger] of shapes) {
    for (const firstPy of [true, false]) {
      rmSync(store, { recursive: true, force: true });
      writeFileSync(ledger, "");
      const first = callCli(firstPy, keyed(args));
      assert.equal(first.status, 0, `${label}/${firstPy}: ${first.stdout}${first.stderr}`);
      const rec = readReceipt();
      assert.deepEqual(rec.streams, writesLedger ? [ledger] : [], label);
      assert.deepEqual(rec.files, [], label);
      assert.equal(rows().length, writesLedger ? 1 : 0, label);
      assert.deepEqual(callCli(!firstPy, keyed(args)), first, `${label} cross-replay`);
      assert.equal(rows().length, writesLedger ? 1 : 0, `${label} replay writes nothing`);
    }
  }
});

void test("C2 fresh host: keyed scope receipt records newly created host-id identically to Python", () => {
  const xdg = join(root, "xdg");
  const seen = [true, false].map((python) => {
    rmSync(store, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
    writeFileSync(ledger, "");
    const res = callCli(python, keyed(receiptArgs), { XDG_STATE_HOME: xdg, AO_HOST_ID: "" });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    return readReceipt().files;
  });
  const hostId = join(xdg, "agent-orchestration", "host-id");
  assert.deepEqual(seen[0], [{ path: hostId, transient: false }]);
  assert.deepEqual(seen[1], seen[0]);
});

void test("C3: keyed scope replay never revalidates even after repo edit or review-cap row", () => {
  const first = callCli(false, keyed(receiptArgs));
  assert.equal(first.status, 0, first.stdout + first.stderr);
  writeFileSync(join(repo, "a.txt"), "dirty-after-receipt\n");
  writeFileSync(
    ledger,
    JSON.stringify({
      event: "review-cap",
      repo: "demo",
      ref: "item-1",
      decision: "close-and-redesign",
      ts: NOW,
    }) + "\n",
    { flag: "a" },
  );
  const before = rows().length;
  assert.deepEqual(callCli(false, keyed(receiptArgs)), first);
  assert.deepEqual(callCli(true, keyed(receiptArgs)), first);
  assert.equal(rows().length, before);
});

void test("C4/C5: keyed scope conflict and mid-flight crash match Python over CLI and RPC", () => {
  assert.equal(callCli(false, keyed(plain)).status, 0);
  const other = keyed([...plain, "--max-files", "1"]);
  const pyConflict = callCli(true, other);
  assert.equal(pyConflict.status, 1);
  assert.ok(pyConflict.stdout.includes("reuse the original command"));
  assert.deepEqual(callCli(false, other), pyConflict);
  const rpcConflict = callRpc(false, {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "scope", argv: other.slice(1) },
  });
  assert.deepEqual(
    JSON.parse(rpcConflict ?? ""),
    JSON.parse(
      callRpc(true, {
        jsonrpc: "2.0",
        id: 1,
        method: "mutate",
        params: { command: "scope", argv: other.slice(1) },
      }) ?? "",
    ),
  );
  const saved = readReceipt();
  writeFileSync(
    receiptFile(),
    JSON.stringify({ fingerprint: saved.fingerprint, ledger: saved.ledger }),
  );
  const pyCrash = callCli(true, keyed(plain));
  assert.equal(pyCrash.status, 1);
  assert.ok(pyCrash.stdout.includes("inspect the interrupted mutation"));
  assert.deepEqual(callCli(false, keyed(plain)), pyCrash);
  assert.equal(readReceipt().result, undefined);
});

void test("C7/C8/C10: --help leaves no store, unkeyed matches main, failed first call replays once", () => {
  assert.deepEqual(callCli(false, ["scope", "--help", "--idempotency-key", "k1"]), DEFERRED);
  assert.equal(existsSync(store), false);
  const pyHelp = callCli(true, ["scope", "--help", "--idempotency-key", "k1"]);
  assert.equal(pyHelp.status, 0);
  assert.equal(existsSync(store), false);
  const helpRpc = callRpc(false, {
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: { command: "scope", argv: ["--help", "--idempotency-key", "k1"] },
  });
  assert.equal(helpRpc, undefined);
  assert.equal(existsSync(store), false);
  const pyHelpRpc = JSON.parse(
    callRpc(true, {
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "scope", argv: ["--help", "--idempotency-key", "k1"] },
    }) ?? "",
  ) as { result: { status: number; writes: boolean } };
  assert.deepEqual([pyHelpRpc.result.status, pyHelpRpc.result.writes], [0, false]);
  assert.equal(existsSync(store), false);

  const unkeyedPy = callCli(true, receiptArgs);
  writeFileSync(ledger, "");
  const unkeyedTs = callCli(false, receiptArgs);
  assert.deepEqual(unkeyedTs, unkeyedPy);
  assert.equal(existsSync(store), false);

  writeFileSync(join(repo, "a.txt"), "dirty\n");
  const dirty = [
    "scope",
    "--base",
    base,
    "--ref",
    "item-1",
    "--author",
    "codex:gpt-6-2-sol@medium",
    "--author-role",
    "implementer",
  ];
  const failTs = callCli(false, keyed(dirty, "kfail"));
  assert.equal(failTs.status, 1);
  assert.equal(failTs.stdout.split("use a new --idempotency-key").length, 2);
  assert.deepEqual(callCli(true, keyed(dirty, "kfail")), failTs);
  assert.deepEqual(callCli(false, keyed(dirty, "kfail")), failTs);
});

void test("C9: FORGE flags on keyed gates stay deferred on first run and replay unchanged", () => {
  const lc = [
    "land-check",
    "--ref",
    "github.com/org/demo#15",
    "--risk",
    "low",
    "--repo-dir",
    repo,
    "--target",
    "github.com/org/demo#15",
    "--adapter",
    adapter,
    "--write-receipt",
    join(state, "pr.json"),
  ];
  assert.deepEqual(callCli(false, keyed(lc)), DEFERRED);
  assert.equal(existsSync(store), false);
  assert.equal(existsSync(adapterLog), false);
});

void test("C11/C13: deferred scope forms leave zero files and closed store refuses like Python", () => {
  const deferredForms: [string, readonly string[], Record<string, string>][] = [
    ["unsafe base", keyed(["scope", "--base=-bad"]), {}],
    ["ledger inside checkout", keyed([...receiptArgs, "--ledger", join(repo, "inside.jsonl")]), {}],
    ["abbreviated key", ["scope", "--base", base, "--idempotency=k1"], {}],
    [
      "repeated key",
      ["scope", "--base", base, "--idempotency-key", "k1", "--idempotency-key", "k2"],
      {},
    ],
    ["after boolean flag", ["scope", "--base", base, "--full", "--idempotency-key", "k1"], {}],
    ["hybrid engine", keyed(plain), { AO_ENGINE: "hybrid" }],
  ];
  for (const [label, args, extra] of deferredForms) {
    const scopeDir = extra.AO_ENGINE === "hybrid" ? state : root;
    const before = tree(scopeDir);
    assert.deepEqual(callCli(false, args, extra), DEFERRED, label);
    assert.deepEqual(tree(scopeDir), before, `${label}: zero writes`);
  }
  writeFileSync(assets, "preferences:\n  runtime: {slice_overrides: {scope: python}}\n");
  const beforeOverride = tree();
  assert.deepEqual(callCli(false, keyed(plain)), DEFERRED);
  assert.deepEqual(tree(), beforeOverride);

  writeFileSync(assets, ASSETS);
  mkdirSync(join(store, ".sweep.lock"), { recursive: true });
  const pyRefuse = callCli(true, keyed(receiptArgs));
  assert.equal(pyRefuse.status, 1);
  assert.deepEqual(callCli(false, keyed(receiptArgs)), pyRefuse);
  assert.equal(rows().length, 0);
});

void test("C12: closed state dir (0500) + writable .idempotency (0700) keeps read-only & replay native, defers receipt flags", () => {
  assert.equal(callCli(true, keyed(receiptArgs, "stored")).status, 0);
  chmodSync(state, 0o500);
  try {
    const pyPlain = callCli(true, keyed(plain, "ro-py"));
    const tsPlain = callCli(false, keyed(plain, "ro-ts"));
    assert.equal(pyPlain.status, 0);
    assert.deepEqual(tsPlain, pyPlain);

    assert.deepEqual(
      callCli(false, keyed(receiptArgs, "stored")),
      callCli(true, keyed(receiptArgs, "stored")),
    );

    const before = readdirSync(store).sort();
    for (const [label, args] of [
      ["full receipt", keyed(receiptArgs, "rec-full")],
      ["--ref only", keyed(["scope", "--base", base, "--ref", "item-1"], "rec-ref")],
      [
        "--author only",
        keyed(["scope", "--base", base, "--author", "codex:gpt-6-2-sol@medium"], "rec-author"),
      ],
      [
        "--author-role only",
        keyed(["scope", "--base", base, "--author-role", "implementer"], "rec-role"),
      ],
    ] as const) {
      assert.deepEqual(callCli(false, args), DEFERRED, label);
      assert.deepEqual(readdirSync(store).sort(), before, `${label}: store untouched`);
    }
  } finally {
    chmodSync(state, 0o700);
  }
});

void test("C14/C15/C16: RPC query, notification, 1-element batch, and mixed batch parity", () => {
  const qReq = {
    jsonrpc: "2.0",
    id: 1,
    method: "query",
    params: { command: "scope", argv: keyed(plain.slice(1)) },
  };
  assert.deepEqual(JSON.parse(callRpc(false, qReq) ?? ""), JSON.parse(callRpc(true, qReq) ?? ""));

  const notifyReq = {
    jsonrpc: "2.0",
    method: "mutate",
    params: { command: "scope", argv: keyed(receiptArgs.slice(1), "kn") },
  };
  assert.equal(callRpc(false, notifyReq), "");
  assert.equal(rows().length, 1);
  assert.equal(callRpc(false, notifyReq), "");
  assert.equal(rows().length, 1);

  const singleBatch = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "scope", argv: keyed(plain.slice(1), "kb1") },
    },
  ];
  assert.deepEqual(
    JSON.parse(callRpc(false, singleBatch) ?? ""),
    JSON.parse(callRpc(true, singleBatch) ?? ""),
  );

  const mixedBatch = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: { command: "scope", argv: keyed(receiptArgs.slice(1), "kbm") },
    },
    { jsonrpc: "2.0", id: 2, method: "query", params: { command: "severity", argv: [] } },
  ];
  const beforeRows = rows().length;
  assert.equal(callRpc(false, mixedBatch), undefined);
  assert.equal(rows().length, beforeRows);
  const blocked = JSON.parse(callRpc(false, mixedBatch, { AO_ALLOW_PYTHON: "0" }) ?? "") as {
    error?: { code: number };
  }[];
  assert.deepEqual(
    blocked.map((r) => r.error?.code),
    [-32000, -32000],
  );
  assert.equal(rows().length, beforeRows);
});

void test("C17: admission probe creates zero files/dirs and invokes zero flock; repeat unkeyed scope marks no write", () => {
  const missingDir = join(root, "missing-dir");
  const missingLedger = join(missingDir, "ledger.jsonl");
  const env = baseEnv();
  const route = {
    env,
    assets: { preferences: { runtime: { engine: "ts" } } },
    nativeAvailable: false,
    nodeAvailable: true,
  };
  const caller = { cwd: repo, env };
  const run = (cmd: string, args: readonly string[], c: { cwd: string; env: NodeJS.ProcessEnv }) =>
    rpcHandler(cmd)(cmd, args, { cwd: c.cwd, route: { ...route, env: c.env } });

  const withMissing = [...receiptArgs.slice(1), "--ledger", missingLedger];
  const gate = gateCall("scope", withMissing, caller, run);
  assert.ok(gate?.probe !== undefined);
  const before = tree();
  assert.equal(gate.probe(), undefined);
  assert.equal(
    existsSync(missingDir),
    false,
    "rehearsal must not create --ledger parent directory",
  );
  assert.deepEqual(tree(), before);

  // Real keyed run with missing --ledger dir succeeds and creates ledger cleanly.
  const created = callCli(false, keyed(["scope", ...withMissing], "k-mkdir"));
  assert.equal(created.status, 0, created.stdout + created.stderr);
  assert.equal(existsSync(missingLedger), true);

  // Repeat unkeyed scope on existing ledger dir must not call markWrite before decide().
  const effectsBefore = effectCount();
  const repeat = rehearse(() => run("scope", withMissing, caller));
  assert.equal(repeat?.status, "handled");
  assert.equal(effectCount(), effectsBefore);
  assert.equal(beforeEffects(() => run("scope", ["--base", base], caller))?.status, "handled");

  // Strace check on the VALID admission probe (gate.probe() reaching withScopeLock) AND on a
  // deferred keyed scope reaching scope-store.ts (ledger inside checkout): 0 flock & 0 mkdir.
  const tracer = "/usr/bin/strace";
  if (existsSync(tracer)) {
    const checkTraced = (
      args: string[],
      trEnv: Record<string, string>,
      code: number,
      out?: string,
    ) => {
      const tr = spawnSync(tracer, ["-f", "-e", "trace=flock,mkdir,mkdirat", ...args], {
        cwd: repo,
        env: trEnv,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      if (tr.error !== undefined || tr.stderr.includes("Operation not permitted")) return;
      assert.equal(tr.status, code, tr.stderr);
      if (out !== undefined) assert.equal(tr.stdout.trim(), out);
      const hits = tr.stderr
        .split("\n")
        .filter((l) => l.includes("flock(") || (l.includes("mkdir") && l.includes(root)));
      assert.deepEqual(hits, [], tr.stderr);
    };
    const probeDir = join(root, "never-dir");
    const probeArgs = [...receiptArgs.slice(1), "--ledger", join(probeDir, "ledger.jsonl")];
    const probeCode =
      `import { gateCall } from ${JSON.stringify(join(import.meta.dirname, "keyed-gates.ts"))};` +
      `import { rpcHandler } from ${JSON.stringify(join(import.meta.dirname, "rpc-gates.ts"))};` +
      `const env = process.env, route = { env, assets: { preferences: { runtime: { engine: "ts" } } }, nativeAvailable: false, nodeAvailable: true };` +
      `const run = (cmd, a, c) => rpcHandler(cmd)(cmd, a, { cwd: c.cwd, route: { ...route, env: c.env } });` +
      `const g = gateCall("scope", ${JSON.stringify(probeArgs)}, { cwd: ${JSON.stringify(repo)}, env }, run);` +
      `console.log("PROBE_OK:" + String(g?.probe?.()));`;
    checkTraced(
      [process.execPath, "--input-type=module", "-e", probeCode],
      baseEnv(),
      0,
      "PROBE_OK:undefined",
    );
    assert.equal(existsSync(probeDir), false);
    checkTraced(
      [process.execPath, cli, ...keyed([...receiptArgs, "--ledger", join(repo, "inside.jsonl")])],
      baseEnv({ AO_ENGINE: "ts", PATH: `${stub}:${process.env.PATH ?? ""}` }),
      97,
    );
    assert.equal(existsSync(join(repo, "inside.jsonl")), false);
  }
});
