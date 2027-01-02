import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { executeRpc } from "../rpc-executor.ts";

const DEFERRED = { status: 97, stdout: "", stderr: "" };
const cli = join(import.meta.dirname, "../cli.ts");
const bridge = join(import.meta.dirname, "../../bridge.py");
const NOW = "2027-01-02T00:00:00Z";
const ASSETS =
  "preferences: {}\nproviders:\n  - {id: codex, plan: Fixture, policy: spend-first, status: ok}\n";

const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "keyed-scope-r1-")));
const repo = join(root, "repo");
const state = join(root, "state");
const stub = join(root, "stub");
const ledger = join(state, "ledger.jsonl");
const assets = join(state, "assets.yaml");
const store = join(state, ".idempotency");

mkdirSync(repo);
mkdirSync(stub);
writeFileSync(join(stub, "python3"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });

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
  for (const name of ["state", "sub", "linked-store", "xdg"])
    rmSync(join(repo, name), { recursive: true, force: true });
  mkdirSync(state);
  writeFileSync(assets, ASSETS);
  writeFileSync(ledger, "");
});

const baseEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  HOME: root,
  AGENT_ORCHESTRATION_ASSETS: assets,
  LANG: "C.UTF-8",
  AO_HOST_ID: "host1",
  ...extra,
});

function callCli(
  python: boolean,
  args: readonly string[],
  extra: Record<string, string> = {},
  cwd = repo,
) {
  const env = baseEnv({
    ...extra,
    AO_ENGINE: extra.AO_ENGINE ?? (python ? "python" : "ts"),
    PATH: `${python ? "" : `${stub}:`}${process.env.PATH ?? ""}`,
  });
  const res = spawnSync(
    python ? "python3" : process.execPath,
    python ? ["-IB", bridge, "--cli", ...args] : [cli, ...args],
    { cwd, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.ifError(res.error);
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function callRpc(
  python: boolean,
  command: string,
  argv: readonly string[],
  extra: Record<string, string> = {},
  pipe = false,
  cwd = repo,
) {
  const env = baseEnv({ ...extra, AO_ENGINE: extra.AO_ENGINE ?? (python ? "python" : "ts") });
  const req = { jsonrpc: "2.0", id: 1, method: "mutate", params: { command, argv } };
  const raw = Buffer.from(JSON.stringify(req));
  if (python) {
    const res = spawnSync("python3", ["-IB", bridge], {
      input: raw,
      cwd,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  }
  return executeRpc(raw, { cwd, env, umask: 0o077 }, {}, pipe);
}

const receiptBytes = (dir = store) => {
  const name = readdirSync(dir).find((file) => file.endsWith(".json"));
  assert.ok(name !== undefined, "expected one receipt file");
  return readFileSync(join(dir, name), "utf8");
};

void test("R1 (C18): non-opaque arguments defer cleanly over CLI, RPC, and pipe without crashing", () => {
  const cases: [string, readonly string[], Record<string, string>][] = [
    [
      "emoji in --expect",
      ["scope", "--base", base, "--expect", "x😀", "--idempotency-key", "test"],
      {},
    ],
    [
      "combining mark in --expect",
      ["scope", "--base", base, "--expect", "cafe\u0301.txt", "--idempotency-key", "comb"],
      {},
    ],
    [
      "non-ASCII under LC_ALL=C PYTHONUTF8=0",
      ["scope", "--base", base, "--expect", "café.txt", "--idempotency-key", "locale"],
      { LC_ALL: "C", PYTHONUTF8: "0" },
    ],
    [
      "sibling gate (review-round) emoji",
      ["review-round", "--self", "--ref", "x😀", "--run-id", "r1", "--idempotency-key", "rr"],
      {},
    ],
  ];
  for (const [label, args, extra] of cases) {
    rmSync(store, { recursive: true, force: true });
    assert.deepEqual(callCli(false, args, extra), DEFERRED, `${label}: CLI first`);
    assert.equal(existsSync(store), false, `${label}: no store after CLI defer`);
    for (const pipe of [false, true]) {
      assert.equal(
        callRpc(false, args[0] ?? "", args.slice(1), extra, pipe),
        undefined,
        `${label}: rpc pipe=${pipe}`,
      );
      assert.equal(existsSync(store), false, `${label}: no store after RPC defer`);
    }
    const py = callCli(true, args, extra);
    assert.equal(py.status, 0, `${label}: Python first: ${py.stdout}${py.stderr}`);
    assert.deepEqual(callCli(false, args, extra), DEFERRED, `${label}: CLI replay defers cleanly`);
    assert.deepEqual(callCli(true, args, extra), py, `${label}: Python replay`);
  }
  // Positive control: opaque non-ASCII under UTF-8 locale stays native.
  rmSync(store, { recursive: true, force: true });
  const control = ["scope", "--base", base, "--expect", "café.txt", "--idempotency-key", "ok-utf8"];
  assert.equal(callCli(false, control).status, 0);
});

void test("R3 (C19): keyed scope whose receipt store or fresh host-id lives inside checkout defers pre-effect", () => {
  const repoState = join(repo, "state");
  const repoAssets = join(repoState, "assets.yaml");
  const repoStore = join(repoState, ".idempotency");
  mkdirSync(repoState);
  writeFileSync(repoAssets, ASSETS);
  const args = ["scope", "--full", "--base", base, "--max-files", "5", "--idempotency-key", "test"];

  // Exact R3 repro: AGENT_ORCHESTRATION_ASSETS inside unignored repo/state.
  assert.deepEqual(callCli(false, args, { AGENT_ORCHESTRATION_ASSETS: repoAssets }), DEFERRED);
  assert.equal(existsSync(repoStore), false);
  assert.equal(
    callRpc(false, "scope", args.slice(1), { AGENT_ORCHESTRATION_ASSETS: repoAssets }),
    undefined,
  );
  assert.equal(existsSync(repoStore), false);
  const py = callCli(true, args, { AGENT_ORCHESTRATION_ASSETS: repoAssets });
  assert.equal(py.status, 0);
  assert.ok(py.stdout.includes("files: 6/5") && py.stdout.includes("action: trim:"), py.stdout);

  // Explicit --assets inside checkout and subdir cwd.
  rmSync(repoStore, { recursive: true, force: true });
  const withFlag = [...args, "--assets", "state/assets.yaml"];
  assert.deepEqual(callCli(false, withFlag), DEFERRED);
  assert.equal(existsSync(repoStore), false);
  const sub = join(repo, "sub");
  mkdirSync(sub);
  assert.deepEqual(callCli(false, args, { AGENT_ORCHESTRATION_ASSETS: repoAssets }, sub), DEFERRED);
  assert.equal(existsSync(repoStore), false);

  // External assets whose .idempotency is a symlink into the checkout.
  const linked = join(repo, "linked-store");
  mkdirSync(linked);
  symlinkSync(linked, store);
  assert.deepEqual(callCli(false, args), DEFERRED);
  assert.deepEqual(readdirSync(linked), []);
  rmSync(store, { force: true });

  // External assets, fresh host-id with XDG_STATE_HOME inside checkout on working-tree receipt scope.
  const repoXdg = join(repo, "xdg");
  const wtReceipt = [
    "scope",
    "--base",
    base,
    "--ref",
    "item-1",
    "--author",
    "codex:gpt-6-2-sol@medium",
    "--author-role",
    "implementer",
    "--now",
    NOW,
    "--idempotency-key",
    "wt-host",
  ];
  assert.deepEqual(
    callCli(false, wtReceipt, { AO_HOST_ID: "", XDG_STATE_HOME: repoXdg }),
    DEFERRED,
  );
  assert.equal(existsSync(repoXdg), false);
  assert.equal(existsSync(store), false);
  // External XDG_STATE_HOME symlink pointing into the checkout must also resolve via physical().
  mkdirSync(repoXdg);
  const xdgLink = join(root, "xdg-link");
  rmSync(xdgLink, { force: true });
  symlinkSync(repoXdg, xdgLink);
  assert.deepEqual(
    callCli(false, wtReceipt, { AO_HOST_ID: "", XDG_STATE_HOME: xdgLink }),
    DEFERRED,
  );
  assert.deepEqual(readdirSync(repoXdg), []);
  assert.equal(existsSync(store), false);
  rmSync(xdgLink, { force: true });

  // Positive controls: external store stays native, including XDG_STATE_HOME inside checkout when AO_HOST_ID is set.
  assert.equal(callCli(false, args).status, 0);
  assert.equal(callCli(false, wtReceipt, { XDG_STATE_HOME: repoXdg }).status, 0);
});

void test("R6 (C20): --full unresolved ref retry advisory preserves --idempotency-key identically to Python", () => {
  const recFor = (ref: string) => [
    "--full",
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--author",
    "codex:gpt-6-2-sol@medium",
    "--author-role",
    "implementer",
    "--now",
    NOW,
  ];
  const variants: [string, readonly string[]][] = [
    ["#12 separate end", [...recFor("#12"), "--idempotency-key", "test"]],
    ["PR-5 separate end", [...recFor("PR-5"), "--idempotency-key", "test"]],
    ["team/example#7 separate end", [...recFor("team/example#7"), "--idempotency-key", "test"]],
    ["#12 inline start", ["--idempotency-key=test", ...recFor("#12")]],
  ];
  for (const [label, argv] of variants) {
    rmSync(store, { recursive: true, force: true });
    writeFileSync(ledger, "");
    const py = callCli(true, ["scope", ...argv]);
    const pyRec = receiptBytes();
    assert.equal(py.status, 0, `${label}: ${py.stdout}${py.stderr}`);
    assert.ok(
      py.stdout.includes("retry: orch.py scope ") && py.stdout.includes("--idempotency-key"),
      py.stdout,
    );

    rmSync(store, { recursive: true, force: true });
    writeFileSync(ledger, "");
    const ts = callCli(false, ["scope", ...argv]);
    assert.deepEqual(ts, py, `${label}: CLI stdout/stderr`);
    assert.equal(receiptBytes(), pyRec, `${label}: CLI receipt`);

    rmSync(store, { recursive: true, force: true });
    writeFileSync(ledger, "");
    const rpcPy = JSON.parse(callRpc(true, "scope", argv) ?? "") as unknown;
    rmSync(store, { recursive: true, force: true });
    writeFileSync(ledger, "");
    const rpcTs = JSON.parse(callRpc(false, "scope", argv) ?? "") as unknown;
    assert.deepEqual(rpcTs, rpcPy, `${label}: RPC`);
  }
  // Negative control: unkeyed --full keeps retry advisory without --idempotency-key.
  writeFileSync(ledger, "");
  const unkeyedPy = callCli(true, ["scope", ...recFor("#12")]);
  writeFileSync(ledger, "");
  const unkeyedTs = callCli(false, ["scope", ...recFor("#12")]);
  assert.deepEqual(unkeyedTs, unkeyedPy);
  assert.equal(unkeyedTs.stdout.includes("--idempotency-key"), false);
});
