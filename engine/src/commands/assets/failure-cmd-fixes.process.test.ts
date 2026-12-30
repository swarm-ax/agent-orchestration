// Regression tests for PR #1977 R1 review findings F1-F3 (AC-16c).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { runFailureCommand } from "./entry-failure-cmd.ts";
import type { FailureEnv } from "./failure-args.ts";

const HOST = "0123456789abcdef0123456789abcdef\n";
const NOW = "2026-06-15T12:00:00Z";
const BASE_ASSETS = "version: 1\nproviders:\n  - id: claude\n    status: ok\n";

type Box = {
  home: string;
  repo: string;
  assetsPath: string;
  ledger: string;
  env: FailureEnv;
};

function makeBox(t: TestContext, assets = BASE_ASSETS, extraEnv?: Record<string, string>): Box {
  const dir = mkdtempSync(join(tmpdir(), "ao-ac16c-fix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [home, repo] = [join(dir, "home"), join(dir, "repo")];
  const state = join(home, ".local/state/agent-orchestration");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(state, "host-id"), HOST, { mode: 0o600 });
  const assetsPath = join(home, "assets.yaml");
  writeFileSync(assetsPath, assets);
  writeFileSync(
    join(repo, ".agents/orchestration.md"),
    "# Orchestration\n\n- Repo-name: sample-repo\n",
  );
  execFileSync("git", ["init", "-q", repo], {
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const env: FailureEnv = {
    cwd: repo,
    assetsPath,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      LANG: "C.UTF-8",
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      ...extraEnv,
    },
    skillVersion: "0.144.6",
    durable: false,
  };
  return { home, repo, assetsPath, ledger: join(home, "ledger.jsonl"), env };
}

await test("F1: busy ledger.jsonl.write.lock.sqlite defers cleanly without triggering writeGuard", (t) => {
  const box = makeBox(t);
  const initial = '{"event":"note","ref":"seed"}\n';
  writeFileSync(box.ledger, initial);
  const lockDb = new DatabaseSync(`${box.ledger}.write.lock.sqlite`);
  t.after(() => {
    try {
      lockDb.exec("ROLLBACK");
    } catch {
      /* already closed */
    }
    lockDb.close();
  });
  lockDb.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
  resetWrite();
  const res = runFailureCommand(
    [
      "mystery crash",
      "--ref",
      "f1-lock",
      "--role",
      "implementer",
      "--now",
      NOW,
      "--ledger",
      box.ledger,
      "--repo",
      box.repo,
    ],
    box.env,
  );
  assert.equal(res.status, "defer", `expected defer, got ${JSON.stringify(res)}`);
  assert.ok(res.reason.includes("lock is unusable or busy"), res.reason);
  assert.equal(
    writeGuard(["failure"]),
    undefined,
    "writeGuard must not trip before any byte is written",
  );
  assert.equal(readFileSync(box.ledger, "utf8"), initial);
});

await test("F2: active harness refusal overlay handles refusal matching Python", (t) => {
  const assets = [
    "version: 1",
    "providers:",
    "  - id: claude",
    "    status: ok",
    "harnesses:",
    "  t3:",
    "    preferences:",
    "      refusal:",
    "        patterns:",
    "          '*':",
    "            - '^custom_block$'",
    "",
  ].join("\n");
  const box = makeBox(t, assets, { T3CODE_THREAD_ID: "thread-f2" });
  const initial = '{"event":"note","ref":"seed"}\n';
  writeFileSync(box.ledger, initial);
  resetWrite();
  const res = runFailureCommand(
    [
      "finish_reason=custom_block",
      "--ref",
      "f2-ov",
      "--role",
      "implementer",
      "--now",
      NOW,
      "--ledger",
      box.ledger,
      "--repo",
      box.repo,
    ],
    box.env,
  );
  assert.equal(res.status, "handled", res.status === "defer" ? res.reason : "");
  assert.equal(res.exitCode, 0);
  assert.ok(res.stdout.includes("--failure-class refusal"), res.stdout);
});

await test("F3: empty --ledger and --repo fail before any write", (t) => {
  for (const [name, extra] of [
    ["empty-ledger", ["--ledger", "", "--repo"]],
    ["empty-ledger-eq", ["--ledger=", "--repo"]],
    ["empty-repo", ["--repo", ""]],
    ["empty-repo-eq", ["--repo="]],
  ] as const) {
    const box = makeBox(t);
    const defaultLedger = join(box.home, "ledger.jsonl");
    const argv = name.startsWith("empty-ledger")
      ? [
          "mystery crash",
          "--ref",
          "f3-1",
          "--role",
          "implementer",
          "--now",
          NOW,
          ...extra,
          box.repo,
        ]
      : [
          "mystery crash",
          "--ref",
          "f3-2",
          "--role",
          "implementer",
          "--now",
          NOW,
          "--ledger",
          defaultLedger,
          ...extra,
        ];
    resetWrite();
    const res = runFailureCommand(argv, box.env);
    assert.equal(res.status, "handled", `${name}: ${JSON.stringify(res)}`);
    assert.equal(res.exitCode, 1);
    assert.ok(res.stdout.includes("requires a non-empty path"));
    assert.equal(res.stderr, "");
    assert.equal(writeGuard(["failure"]), undefined, `${name}: writeGuard tripped`);
    assert.equal(existsSync(defaultLedger), false, `${name}: ledger must not be created`);
    assert.deepEqual(
      readdirSync(box.home).filter((n) => n.includes(".lock")),
      [],
      `${name}: lockfile created`,
    );
  }
});

await test("a friction append that defers under the ledger lock answers a rerun action", (t) => {
  const box = makeBox(t);
  const initial = '{"event":"note","ref":"seed"}\n';
  writeFileSync(box.ledger, initial);
  // Read after the preflight and before the lock: the ledger turns into one only Python appends to.
  const env: FailureEnv = {
    ...box.env,
    get durable() {
      writeFileSync(`${box.ledger}.order`, "");
      return false;
    },
  };
  resetWrite();
  const res = runFailureCommand(
    [
      "boom",
      "--ref",
      "https://user:secret@example.com/acme/repo/issues/1",
      "--role",
      "implementer",
      "--ledger",
      box.ledger,
      "--repo",
      box.repo,
    ],
    env,
  );
  assert.equal(res.status, "handled", JSON.stringify(res));
  assert.equal(res.exitCode, 1);
  assert.ok(res.stdout.startsWith("action: ledger changed during write; check "), res.stdout);
  assert.ok(res.stdout.includes(" and rerun failure boom --ref "), res.stdout);
  assert.ok(!res.stdout.includes("secret"));
  assert.equal(readFileSync(box.ledger, "utf8"), initial);
});
