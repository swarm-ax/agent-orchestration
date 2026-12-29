import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { client, isolate } from "../../../tooling/daemon-fixture.ts";
import { snapshot } from "../../host/probe-argv.fixture.ts";
import { json, node } from "../../slice-router/probe-harness.fixture.ts";
import { runDiscover } from "../ops/discover.ts";
import {
  account,
  assertHistory,
  CLAUDE,
  claudeFixture,
  NOW,
  readCache,
  usage,
  verified,
} from "./probe-claude-live-fixture.process.test.ts";

// Omitted provider, explicit offers and cached offers share the live sampler with RPC and MCP.
// Filtered targets make zero attempts. Caller account settings and assets determine cache ownership.
const SECOND = "  - id: other\n    probe: {kind: claude, config_dir: ~/other}\n";
const OFFER = "claude:model";

for (const route of ["inline offers", "offer file", "bridge snapshot"] as const) {
  void test(`the public Claude sampler honors ${route} without probing the other account`, (t) => {
    const f = claudeFixture(t, CLAUDE + SECOND);
    account(f.accountDir);
    account(join(f.home, "other"));
    const args = [...f.argv];
    const env = { ...f.env, AGENT_ORCHESTRATION_ASSETS: f.assets };
    if (route === "inline offers") args.push(`--available=${OFFER}`);
    if (route === "offer file") {
      fs.writeFileSync(join(f.cwd, "offers"), OFFER + "\n");
      args.push("--available=@offers");
    }
    let saved: Buffer | undefined;
    const discovery = join(f.cwd, "discovery.json");
    if (route === "bridge snapshot") {
      Object.assign(env, { AGENT_ORCHESTRATION_HARNESS: "t3", AO_DISCOVERY_FILE: discovery });
      fs.writeFileSync(
        join(f.cwd, "offers.json"),
        JSON.stringify({
          providers: [
            { id: "claude", canRunChildTask: true, models: ["model"] },
            { id: "other", canRunChildTask: false, models: ["model"] },
          ],
        }),
      );
      const out = runDiscover(["--from", "offers.json", "--harness", "t3"], { cwd: f.cwd, env });
      assert.equal(out.exitCode, 0, out.stdout + out.stderr);
      saved = fs.readFileSync(discovery);
    }
    // AO_ALLOW_PYTHON=0 bypasses the discovery bridge. Run the normal CLI with only
    // the fixture executables on PATH so a Python fallback cannot satisfy this test.
    const run =
      route === "bridge snapshot"
        ? node(["probe", ...args], f.cwd, { ...env, AO_ALLOW_PYTHON: "1" })
        : undefined;
    const out =
      run === undefined
        ? f.probe(args, env)
        : { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
    assert.deepEqual(out, { exitCode: 3, stdout: verified("claude", 90), stderr: "" });
    assert.equal(f.attempts().length, 1);
    assert.deepEqual(readCache(f.cacheFile()).result, usage(90));
    assert.equal(fs.existsSync(f.cacheFile(join(f.home, "other"))), false);
    if (saved !== undefined) assert.deepEqual(fs.readFileSync(discovery), saved);
    assertHistory(f, [["claude", 90]]);
  });
}

void test("distinct Claude accounts in one public plan own separate cache entries", (t) => {
  const f = claudeFixture(t, CLAUDE + SECOND);
  const other = join(f.home, "other");
  account(f.accountDir);
  account(other);
  const out = f.probe([...f.argv, `--available=${OFFER},other:model`]);
  assert.equal(out.exitCode, 3, out.stdout + out.stderr);
  assert.equal(out.stderr, "");
  assert.ok(out.stdout.includes("probed 2 provider(s) (2 low)"), out.stdout);
  assert.equal(f.attempts().length, 2);
  for (const dir of [f.accountDir, other])
    assert.deepEqual(readCache(f.cacheFile(dir)).result, usage(90));
  assertHistory(f, [
    ["claude", 90],
    ["other", 90],
  ]);
});

void test("Codex caller scope filters Claude before sampling", (t) => {
  const f = claudeFixture(t);
  account(f.accountDir);
  const out = f.probe(f.argv, { ...f.env, AGENT_ORCHESTRATION_HARNESS: "codex" });
  assert.deepEqual(out, {
    exitCode: 0,
    stdout: "action: no provider was probed; run select to apply them\n",
    stderr: "",
  });
  assert.deepEqual(f.attempts(), []);
  assert.equal(fs.existsSync(f.cacheDir), false);
  assert.equal(fs.existsSync(f.ledger), false);
  assert.equal(fs.readFileSync(f.assets, "utf8"), CLAUDE);
});

void test("an untargeted fixed-clock Claude probe at the default assets path skips history admission", (t) => {
  const f = claudeFixture(t);
  account(f.accountDir);
  const writer = f.ledger + ".write.lock.sqlite";
  fs.mkdirSync(writer);
  const out = f.probe(["--now", NOW, "--full"]);
  assert.deepEqual(out, {
    exitCode: 3,
    stdout:
      "note: ledger write skipped with --now and no explicit ledger location; to record it, rerun with --ledger <ledger.jsonl>\n" +
      verified("claude", 90),
    stderr: "",
  });
  assert.equal(f.attempts().length, 1);
  assert.equal(fs.statSync(writer).isDirectory(), true);
  assert.equal(fs.existsSync(f.ledger), false);
  assert.equal(fs.existsSync(f.cacheFile()), true);
});

void test("daemon mutate resolves Claude's relative config and cache on the caller's side", async (t) => {
  const f = claudeFixture(t);
  const server = claudeFixture(t);
  account(join(f.cwd, "account"));
  account(server.accountDir);
  server.seedCache();
  const before = snapshot(server.home);
  const { dir, start } = isolate(t);
  process.env = {
    ...server.env,
    XDG_RUNTIME_DIR: dir,
    AO_NO_DAEMON: "0",
    AO_DAEMON_BACKEND: "ts",
    AGENT_ORCHESTRATION_ASSETS: f.assets,
  };
  const child = start();
  await once(child.stdout, "data", { signal: AbortSignal.timeout(15_000) });
  const { remote } = await client(dir);
  process.env = {
    ...f.env,
    CLAUDE_CONFIG_DIR: "account",
    XDG_RUNTIME_DIR: dir,
    AO_NO_DAEMON: "0",
    AGENT_ORCHESTRATION_ASSETS: f.assets,
  };
  const request = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "mutate",
    params: {
      command: "probe",
      harness: "t3",
      argv: ["--now", NOW, "--ledger", f.ledger, `--available=${OFFER}`, "--full"],
    },
  });
  const oldCwd = process.cwd();
  process.chdir(f.cwd);
  try {
    const health = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "daemon.health" });
    assert.partialDeepStrictEqual(json((await remote(health)) ?? "{}"), {
      result: { pid: child.pid, ts_backend: true },
    });
    assert.deepEqual(json((await remote(request)) ?? "{}"), {
      jsonrpc: "2.0",
      id: 1,
      result: { status: 3, stdout: verified("claude", 90), stderr: "" },
    });
  } finally {
    process.chdir(oldCwd);
  }
  assert.deepEqual(f.attempts(), [
    {
      kind: "claude",
      cwd: f.cwd,
      home: f.home,
      valid: true,
      assetsLock: true,
      ledgerLock: false,
    },
  ]);
  assert.deepEqual(readCache(f.cacheFile("account")).result, usage(90));
  assert.equal(fs.existsSync(f.cacheFile()), false);
  assert.deepEqual(snapshot(server.home), before);
  assert.deepEqual(server.attempts(), []);
  assertHistory(f, [["claude", 90]]);
});

void test("stdio MCP probe settles through the public RPC worker with one Claude request", (t) => {
  const f = claudeFixture(t);
  account(f.accountDir);
  const request = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "orch_query",
      arguments: { op: "probe", harness: "t3", available: OFFER, extra: f.argv },
    },
  };
  const out = node(["mcp"], f.cwd, f.env, JSON.stringify(request) + "\n");
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, "");
  assert.partialDeepStrictEqual(json(out.stdout), {
    result: {
      isError: false,
      structuredContent: { op: "probe", status: 3, stdout: verified("claude", 90) },
    },
  });
  assert.equal(f.attempts().length, 1);
  assert.deepEqual(readCache(f.cacheFile()).result, usage(90));
  assertHistory(f, [["claude", 90]]);
});

void test("relative symlink/../target preserves open path, displayed path, and canonical realpath cache/identity", (t) => {
  const f = claudeFixture(
    t,
    "version: 1\nproviders:\n  - id: linked\n    probe: {kind: claude, config_dir: link/../target}\n",
  );
  const realBase = join(f.home, "real-base");
  const realSub = join(realBase, "sub");
  const realTarget = join(realBase, "target");
  const lexicalTarget = join(f.cwd, "target");
  fs.mkdirSync(realSub, { recursive: true });
  fs.symlinkSync(realSub, join(f.cwd, "link"));

  // Missing credentials report the expanded displayed text without premature normalization.
  const missing = f.probe([...f.argv, "--provider=linked"]);
  assert.deepEqual(missing, {
    exitCode: 0,
    stdout:
      "linked: unverified (no OAuth credentials in link/../target)\naction: probed 1 provider(s) (1 unverified); run select to apply them\n",
    stderr: "",
  });

  // Credentials exist only under realpath (not lexicalTarget). Cache uses canonical realpath.
  account(realTarget);
  const ok = f.probe([...f.argv, "--provider=linked"]);
  assert.deepEqual(ok, { exitCode: 3, stdout: verified("linked", 90), stderr: "" });
  assert.equal(f.attempts().length, 1);
  assert.deepEqual(readCache(f.cacheFile(realTarget)).result, usage(90));
  assert.equal(fs.existsSync(f.cacheFile(lexicalTarget)), false);

  // Overlap detection compares realpath: equivalent aliases reuse the canonical cache entry.
  fs.writeFileSync(
    f.assets,
    "version: 1\nproviders:\n  - id: linked\n    probe: {kind: claude, config_dir: link/../target}\n" +
      `  - id: direct\n    probe: {kind: claude, config_dir: ${realTarget}}\n`,
  );
  const overlap = f.probe([...f.argv, "--available=linked:m,direct:m"]);
  assert.equal(overlap.exitCode, 3, overlap.stdout + overlap.stderr);
  assert.equal(overlap.stderr, "");
  assert.ok(overlap.stdout.includes("probed 2 provider(s) (2 low)"), overlap.stdout);
  assert.equal(f.attempts().length, 1);

  // A different real target sharing the same lexical abspath is distinct.
  account(lexicalTarget);
  fs.writeFileSync(
    f.assets,
    "version: 1\nproviders:\n  - id: linked\n    probe: {kind: claude, config_dir: link/../target}\n" +
      `  - id: other\n    probe: {kind: claude, config_dir: ${lexicalTarget}}\n`,
  );
  const distinct = f.probe([...f.argv, "--available=linked:m,other:m", "--fresh"]);
  assert.equal(distinct.exitCode, 3, distinct.stdout + distinct.stderr);
  assert.ok(distinct.stdout.includes("probed 2 provider(s) (2 low)"), distinct.stdout);
  assert.equal(f.attempts().length, 3);
});

void test("distinct real accounts sharing a lexical path keep isolated 429 cooldown caches", (t) => {
  const f = claudeFixture(t);
  const realBase = join(f.home, "real-base");
  const realSub = join(realBase, "sub");
  const realTarget = join(realBase, "target");
  const lexicalTarget = join(f.cwd, "target");
  fs.mkdirSync(realSub, { recursive: true });
  fs.symlinkSync(realSub, join(f.cwd, "link"));
  account(realTarget);
  account(lexicalTarget);
  fs.writeFileSync(
    f.assets,
    "version: 1\nproviders:\n  - id: linked\n    probe: {kind: claude, config_dir: link/../target}\n" +
      `  - id: other\n    probe: {kind: claude, config_dir: ${lexicalTarget}}\n`,
  );
  f.reply({ status: 429, retryAfter: "120" });
  const out = f.probe([...f.argv, "--available=linked:m,other:m", "--fresh"]);
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.equal(out.stderr, "");
  assert.ok(
    out.stdout.includes("linked: unverified (HTTP 429, backing off until 12:02Z)"),
    out.stdout,
  );
  assert.ok(
    out.stdout.includes("other: unverified (HTTP 429, backing off until 12:02Z)"),
    out.stdout,
  );
  assert.equal(f.attempts().length, 2);
  assert.equal(fs.existsSync(f.cacheFile(realTarget)), true);
  assert.equal(fs.existsSync(f.cacheFile(lexicalTarget)), true);
});

void test("directory-style symlink destination ending in slash matches Python and still defers cycles and file targets", (t) => {
  const f = claudeFixture(t);
  const realTarget = join(f.home, "real-dir");
  account(realTarget);
  fs.symlinkSync(realTarget + "/", join(f.cwd, "slash-link"));
  fs.writeFileSync(
    f.assets,
    "version: 1\nproviders:\n  - id: slashed\n    probe: {kind: claude, config_dir: slash-link}\n",
  );
  const ok = f.probe([...f.argv, "--provider=slashed"]);
  assert.deepEqual(ok, { exitCode: 3, stdout: verified("slashed", 90), stderr: "" });
  assert.equal(f.attempts().length, 1);
  assert.deepEqual(readCache(f.cacheFile(realTarget)).result, usage(90));

  // Overlap detection resolves the directory-style symlink destination to the same realpath and reuses cache.
  fs.writeFileSync(
    f.assets,
    "version: 1\nproviders:\n  - id: slashed\n    probe: {kind: claude, config_dir: slash-link}\n" +
      `  - id: direct\n    probe: {kind: claude, config_dir: ${realTarget}}\n`,
  );
  const overlap = f.probe([...f.argv, "--available=slashed:m,direct:m"]);
  assert.equal(overlap.exitCode, 3, overlap.stdout + overlap.stderr);
  assert.equal(overlap.stderr, "");
  assert.ok(overlap.stdout.includes("probed 2 provider(s) (2 low)"), overlap.stdout);
  assert.equal(f.attempts().length, 1);

  // Symlink cycles and file targets with trailing slashes still defer safely.
  const loopA = join(f.cwd, "loop-a");
  const loopB = join(f.cwd, "loop-b");
  fs.symlinkSync(loopB + "/", loopA);
  fs.symlinkSync(loopA + "/", loopB);
  const regular = join(f.cwd, "not-a-dir");
  fs.writeFileSync(regular, "x");
  fs.symlinkSync(regular + "/", join(f.cwd, "file-slash"));
  for (const [name, cfg] of [
    ["loop-a", "loop-a"],
    ["file-slash", "file-slash"],
  ] as const) {
    fs.writeFileSync(
      f.assets,
      `version: 1\nproviders:\n  - id: ${name}\n    probe: {kind: claude, config_dir: ${cfg}}\n`,
    );
    const bad = f.probe([...f.argv, `--provider=${name}`]);
    assert.equal(bad.exitCode, 1, bad.stdout + bad.stderr);
    assert.ok(bad.stderr.includes("unknown probe identity"), bad.stderr);
  }
  assert.equal(f.attempts().length, 1);
});
