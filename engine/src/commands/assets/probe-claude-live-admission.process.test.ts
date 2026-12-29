import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { snapshot } from "../../host/probe-argv.fixture.ts";
import { dispatchSliceC } from "../../slice-router/slice-c.ts";
import { runNodePorted } from "../../slice-router/wire-node.ts";
import {
  account,
  assertHistory,
  at,
  CLAUDE,
  type ClaudeFixture,
  claudeFixture,
  epoch,
  readCache,
  RESET,
  usage,
} from "./probe-claude-live-fixture.process.test.ts";

// Deferred | whole plan, writer or caller path unsafe | zero attempts, locks and publications
// Answered after an attempt | 429, assets race, ledger race, lost dispatch answer | exactly one
// attempt per admitted target, one publication at most, original retry argv, zero Python replays
const CLAUDE_ROW = "  - id: claude\n";
const AGY_ROW = "  - id: antigravity\n";
const HEADER = "version: 1\nproviders:\n";
const BOTH = "--available=antigravity:m,claude:m";
const TARGET = "--provider=claude";

function seedAgy(f: ClaudeFixture): void {
  const body = {
    groups: [
      {
        name: "Fixture",
        models: ["fixture-model"],
        buckets: [{ remaining_fraction: 0.75, window: "weekly", reset_time: RESET }],
      },
    ],
  };
  fs.writeFileSync(
    join(f.bin, "agy"),
    String.raw`#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(f.trace)}, JSON.stringify({
  kind: "agy", cwd: process.cwd(), home: process.env.HOME,
}) + "\n");
process.stdout.write(${JSON.stringify(JSON.stringify(body))});
`,
    { mode: 0o700 },
  );
}

function assertDeferred(f: ClaudeFixture, args: readonly string[], reason: string): void {
  const before = snapshot(f.home);
  const out = f.probe([...f.argv, ...args]);
  assert.equal(out.exitCode, 1, out.stderr + out.stdout);
  assert.equal(out.stdout, "");
  assert.ok(out.stderr.includes(reason), out.stderr);
  assert.ok(out.stderr.includes("rerun with AO_ALLOW_PYTHON unset"), out.stderr);
  assert.deepEqual(f.attempts(), []);
  assert.deepEqual(snapshot(f.home), before);
}

void test("an earlier Antigravity target stays untouched when Claude has no admitted transport", (t) => {
  const f = claudeFixture(t, HEADER + AGY_ROW + CLAUDE_ROW);
  seedAgy(f);
  account(f.accountDir);
  fs.unlinkSync(f.curl);
  assertDeferred(f, [BOTH], "Claude usage transport needs Python");
});

void test("an unstartable curl blocks the batch before Antigravity runs", (t) => {
  const f = claudeFixture(t, HEADER + AGY_ROW + CLAUDE_ROW);
  seedAgy(f);
  account(f.accountDir);
  fs.writeFileSync(f.curl, "#!/missing/fixture/interpreter\n");
  assertDeferred(f, [BOTH], "Claude usage transport needs Python");
});

for (const hit of [false, true]) {
  void test(`equivalent overlapping Claude accounts reuse safely (${hit ? "cache hit" : "live request"})`, (t) => {
    const f = claudeFixture(
      t,
      CLAUDE + "  - id: shared\n    probe: {kind: claude, config_dir: ~/.claude}\n",
    );
    account(f.accountDir);
    if (hit) f.seedCache();
    const out = f.probe([...f.argv, "--available=claude:m,shared:m"]);
    assert.equal(out.exitCode, hit ? 0 : 3, out.stdout + out.stderr);
    assert.equal(out.stderr, "");
    assert.equal(f.attempts().length, hit ? 0 : 1);
    assert.ok(out.stdout.includes(hit ? "claude: ok (42% of 5h" : "claude: low (90% of 5h"));
    assert.ok(out.stdout.includes(hit ? "shared: ok (42% of 5h" : "shared: low (90% of 5h"));
  });
}

void test("a Claude cache containing the credential blocks an earlier Antigravity target", (t) => {
  const f = claudeFixture(t, HEADER + AGY_ROW + CLAUDE_ROW);
  seedAgy(f);
  account(f.accountDir);
  f.seedCache();
  const seeded = JSON.parse(fs.readFileSync(f.cacheFile(), "utf8")) as {
    result: { status_note?: string };
  };
  seeded.result.status_note = "fixture";
  fs.writeFileSync(f.cacheFile(), JSON.stringify(seeded));
  assertDeferred(f, [BOTH], "Claude usage cache reflects the credential");
});

for (const [suffix, reason] of [
  ["assets.yaml.lock.sqlite", "error: assets\n"],
  ["ledger.jsonl.write.lock.sqlite", "ledger path is not a regular file"],
] as const) {
  void test(`Claude defers with ${suffix} unsafe before any request or cache write`, (t) => {
    const f = claudeFixture(t);
    account(f.accountDir);
    fs.mkdirSync(join(f.home, ".config/agent-orchestration", suffix));
    assertDeferred(f, [TARGET], reason);
  });
}

void test("a usage-cache link into another home is rejected before request or publication", (t) => {
  const f = claudeFixture(t);
  const decoy = claudeFixture(t);
  account(f.accountDir);
  decoy.seedCache();
  const foreign = snapshot(decoy.home);
  fs.symlinkSync(decoy.cacheDir, f.cacheDir);
  const original = fs.readFileSync(f.assets);
  const out = f.probe([...f.argv, TARGET]);
  assert.equal(out.exitCode, 1, out.stdout + out.stderr);
  assert.equal(out.stdout, "");
  assert.ok(out.stderr.includes("rerun with AO_ALLOW_PYTHON unset"), out.stderr);
  assert.deepEqual(f.attempts(), []);
  assert.deepEqual(snapshot(decoy.home), foreign);
  assert.equal(fs.readlinkSync(f.cacheDir), decoy.cacheDir);
  assert.deepEqual(fs.readFileSync(f.assets), original);
  assert.equal(fs.existsSync(f.assets + ".lock.sqlite"), false);
  assert.equal(fs.existsSync(f.ledger), false);
});

void test("help, invalid argv and keyed capability mode avoid the configured Claude transport", (t) => {
  const f = claudeFixture(t);
  account(f.accountDir);
  const before = snapshot(f.home);
  const help = f.probe(["--help", "--available=@missing", TARGET]);
  assert.equal(help.exitCode, 0, help.stderr);
  assert.ok(help.stdout.startsWith("usage:") && help.stdout.includes(" probe "), help.stdout);
  const invalid = f.probe([...f.argv, TARGET, "--ledger="]);
  assert.equal(invalid.exitCode, 1);
  assert.ok((invalid.stdout + invalid.stderr).includes("--ledger requires a non-empty path"));
  assertDeferred(f, ["--capabilities", "--idempotency-key=test"], "needs Python");
  assert.deepEqual(f.attempts(), []);
  assert.deepEqual(snapshot(f.home), before);
  const cap = f.probe([...f.argv, "--capabilities"]);
  assert.equal(cap.exitCode, 3, cap.stdout + cap.stderr);
  assert.ok(cap.stdout.includes("claude: low (90% of 5h"), cap.stdout);
  assert.equal(f.attempts().length, 1);
});

for (const claudeFirst of [true, false]) {
  void test(`Claude 429 and Antigravity each settle once with Claude ${claudeFirst ? "first" : "last"}`, (t) => {
    const f = claudeFixture(t, claudeFirst ? CLAUDE + AGY_ROW : HEADER + AGY_ROW + CLAUDE_ROW);
    seedAgy(f);
    account(f.accountDir);
    f.seedCache(at(-301));
    f.reply({ status: 429, retryAfter: "120" });
    const out = f.probe([...f.argv, BOTH]);
    assert.equal(out.exitCode, 0, out.stdout + out.stderr);
    assert.equal(out.stderr, "");
    assert.ok(
      out.stdout.includes(
        "claude: unverified (HTTP 429, backing off until 12:02Z); last known 42%",
      ),
      out.stdout,
    );
    assert.ok(out.stdout.includes("antigravity: ok"), out.stdout);
    const trace = f.attempts();
    assert.deepEqual(
      trace.map(({ kind }) => kind),
      claudeFirst ? ["claude", "agy"] : ["agy", "claude"],
    );
    assert.partialDeepStrictEqual(
      trace.find(({ kind }) => kind === "claude"),
      {
        valid: true,
        assetsLock: true,
        ledgerLock: false,
      },
    );
    assertHistory(f, [["antigravity", 25]]);
    assert.equal(readCache(f.cacheFile()).backoff_until, epoch(at(120)));
  });
}

void test("Claude is not queried again when the assets account changes during its request", (t) => {
  const f = claudeFixture(t);
  account(f.accountDir);
  const replacement = CLAUDE + "    probe: {kind: claude, config_dir: different}\n";
  f.reply({ replacement });
  const args = [...f.argv, TARGET];
  const out = f.probe(args);
  assert.deepEqual(out, {
    exitCode: 1,
    stdout: `action: assets changed during write; rerun orch.py probe ${args.join(" ")}\n`,
    stderr: "",
  });
  assert.deepEqual(
    f.attempts().map(({ kind }) => kind),
    ["claude"],
  );
  assert.deepEqual(readCache(f.cacheFile()).result, usage(90));
  assert.equal(fs.readFileSync(f.assets, "utf8"), replacement);
  assert.equal(fs.existsSync(f.ledger), false);
  assert.equal(fs.existsSync(f.ledger + ".write.lock.sqlite"), false);
});

void test("a ledger replaced during the Claude request keeps the cache and assets and reports one retry", (t) => {
  const f = claudeFixture(t);
  account(f.accountDir);
  f.reply({ ledgerDirectory: true });
  const args = [...f.argv, TARGET];
  const out = f.probe(args);
  assert.deepEqual(out, {
    exitCode: 1,
    stdout: `action: assets saved but quota history changed; rerun orch.py probe ${args.join(" ")}\n`,
    stderr: "",
  });
  assert.deepEqual(
    f.attempts().map(({ kind }) => kind),
    ["claude"],
  );
  assert.deepEqual(readCache(f.cacheFile()).result, usage(90));
  assert.ok(fs.readFileSync(f.assets, "utf8").includes("used_percent: 90"));
  assert.equal(fs.statSync(f.ledger).isDirectory(), true);
  assert.equal(fs.existsSync(f.ledger + ".write.lock.sqlite"), false);
});

void test("a lost dispatch decision after one Claude attempt cannot fall through to Python", async (t) => {
  const f = claudeFixture(t);
  account(f.accountDir);
  fs.unlinkSync(f.assets);
  f.reply({ status: 503 });
  const before = snapshot(f.home);
  let stderr = "";
  const result = await runNodePorted(["probe", ...f.argv, TARGET], {
    env: { ...f.env, AO_ALLOW_PYTHON: "1" },
    cwd: f.cwd,
    python: () => assert.fail("Python ran after the Claude request"),
    stdout: () => assert.fail("the dispatcher lost its answer"),
    stderr: (line) => {
      stderr += line;
    },
    load: () =>
      Promise.resolve((cmd, argv, ctx) => {
        dispatchSliceC(cmd, argv, ctx);
        return { status: "defer", reason: "lost fixture answer" };
      }),
  });
  assert.equal(result, 1);
  assert.ok(stderr.includes("skipped Python fallback"), stderr);
  assert.deepEqual(
    f.attempts().map(({ kind }) => kind),
    ["claude"],
  );
  assert.deepEqual(snapshot(f.home), before);
});
