import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runDispatchCheck } from "../commands-dispatch/entry.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { due } from "./shadow.ts";
import {
  assertGuardStopped,
  cleanEnv,
  cli,
  NOW,
  runActionCheck,
  runOracle,
  sandbox,
  type Box,
} from "./write-guard-harness.process.test.ts";

const DISPATCH_REF = "github.com/o/r#12";
const DISPATCH_RUNG = "claude:claude-opus-5-5@high";
const DISPATCH_ASSETS =
  "version: 1\npreferences:\n  runtime:\n    engine: ts\n  pay_per_use: never\n" +
  "  approved_emergency: [codex:*]\nproviders:\n  - id: claude\n    models: [claude-opus-5-5]\n";
const IDENTITY = {
  version: 1,
  authority: "github.com",
  repo_path: "o/r",
  kind: "pr",
  item_id: "12",
  proof: { fetch: "github.com/o/r" },
};
const RECEIPT_OBJ = {
  event: "select-receipt",
  ts: "2026-03-02T11:00:00+00:00",
  repo: "r",
  ref: cleanRef(DISPATCH_REF),
  run_id: "sel-1",
  role: "reviewer",
  complexity: "standard",
  risk: "low",
  rubric: null,
  rung: DISPATCH_RUNG,
  service_tier: "default",
  candidates: [DISPATCH_RUNG],
  provider_instance: "claude",
  score_breakdown: { [DISPATCH_RUNG]: { capability: 2.0, measured_cost: [1, 2.5] } },
  provisional: false,
  ref_identity: IDENTITY,
  task_shape: "x",
  quota_reason_mask: 0,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "0".repeat(32),
};

const TWO_WRITE_HOOK = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";

const mode = process.env.FAULT_MODE ?? "";
let write1Closed = false;
let closeCount = 0;
let fsyncCount = 0;
const exec = DatabaseSync.prototype.exec;
const close = DatabaseSync.prototype.close;
const fsyncSync = fs.fsyncSync;

DatabaseSync.prototype.exec = function (...args) {
  if (String(args[0]).includes("BEGIN IMMEDIATE")) {
    const loc = String(this.location());
    // Key faults to lock paths and write-1 release instead of raw BEGIN counts (#2180).
    if (mode === "pre-lock" && !write1Closed && loc.endsWith(".reviews.lock.sqlite")) {
      throw new Error("injected write-1 pre-lock fault");
    }
    if (mode === "write2-pre-lock" && write1Closed && loc.endsWith(".write.lock.sqlite")) {
      throw new Error("injected write-2 pre-lock fault");
    }
  }
  return exec.apply(this, args);
};

DatabaseSync.prototype.close = function () {
  const loc = String(this.location());
  close.call(this);
  if (loc.endsWith(".write.lock.sqlite")) write1Closed = true;
  closeCount++;
  if (mode === "write1-post-close" && closeCount === 2) throw new Error("injected write-1 post-close fault");
};

fs.fsyncSync = function (...args) {
  fsyncSync.apply(fs, args);
  fsyncCount++;
  if (mode === "write2-post-write" && fsyncCount === 2) throw new Error("injected write-2 post-write fault");
};
syncBuiltinESMExports();
`;

function gitCommit(cwd: string, file: string, body: string): string {
  const gitEnv = { ...process.env, GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW };
  const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  writeFileSync(join(cwd, file), body);
  assert.equal(spawnSync("git", [...author, "add", file], { cwd, env: gitEnv }).status, 0);
  assert.equal(
    spawnSync("git", [...author, "commit", "-qm", file, "--allow-empty"], { cwd, env: gitEnv })
      .status,
    0,
  );
  return spawnSync("git", ["rev-parse", "HEAD"], {
    cwd,
    encoding: "utf8",
    env: gitEnv,
  }).stdout.trim();
}

function setupDispatch(box: Box, finalReview: boolean): { ledger: string; args: string[] } {
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: box.cwd, encoding: "utf8" }).status, 0);
  assert.equal(
    spawnSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: box.cwd })
      .status,
    0,
  );
  writeFileSync(join(box.cwd, "AGENTS.md"), "## Orchestration\n\n- Repo-name: r\n");
  const cfg = join(box.home, ".config/agent-orchestration");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(join(cfg, "assets.yaml"), DISPATCH_ASSETS);
  writeFileSync(box.hook, TWO_WRITE_HOOK);
  if (!finalReview) {
    writeFileSync(ledger, JSON.stringify(RECEIPT_OBJ) + "\n");
    return {
      ledger,
      args: [
        "dispatch-check",
        "--ref",
        DISPATCH_REF,
        "--selection",
        "sel-1",
        "--now",
        NOW,
        "--worker-run",
        "run-1",
        "--provider",
        "claude",
        "--model",
        "claude-opus-5-5",
        "--effort",
        "high",
        "--service-tier",
        "default",
        "--role",
        "reviewer",
      ],
    };
  }
  const base = gitCommit(box.cwd, "note.txt", "x");
  assert.equal(
    spawnSync("git", ["update-ref", "refs/remotes/origin/main", base], { cwd: box.cwd }).status,
    0,
  );
  assert.equal(
    spawnSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], {
      cwd: box.cwd,
    }).status,
    0,
  );
  const head = gitCommit(box.cwd, "note.txt", "y");
  const rounds = [0, 1, 2].map((at) =>
    JSON.stringify({
      event: "review-round",
      ts: "2026-03-01T11:00:00+00:00",
      repo: "r",
      ref: cleanRef(DISPATCH_REF),
      run_id: `run-${at}0`,
      round: at + 1,
      outcome: "findings",
      ref_identity: IDENTITY,
    }),
  );
  const cap = JSON.stringify({
    event: "review-cap",
    repo: "r",
    ref: cleanRef(DISPATCH_REF),
    decision: "final-review",
    ts: "2026-03-02T10:00:00+00:00",
    base,
    head,
    cycle: "c".repeat(32),
    ref_identity: IDENTITY,
    host_id: "h",
    skill_version: "1.0.0",
    idempotency_key: "1".repeat(32),
  });
  writeFileSync(
    ledger,
    [
      JSON.stringify({ ...RECEIPT_OBJ, base, head, review_families: ["claude"] }),
      ...rounds,
      cap,
    ].join("\n") + "\n",
  );
  return {
    ledger,
    args: [
      "dispatch-check",
      "--ref",
      DISPATCH_REF,
      "--selection",
      "sel-1",
      "--final-review",
      "--base",
      base,
      "--head",
      head,
      "--repo-dir",
      ".",
      "--now",
      NOW,
      "--worker-run",
      "run-1",
      "--provider",
      "claude",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--service-tier",
      "default",
    ],
  };
}

function runWithHook(box: Box, args: string[], extra: Record<string, string | undefined>) {
  return spawnSync(process.execPath, ["--import", box.hook, cli, ...args], {
    cwd: box.cwd,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: cleanEnv(box, extra),
  });
}

for (const finalReview of [false, true]) {
  const modeLabel = finalReview ? "final-review" : "ordinary";
  await test(`dispatch-check ${modeLabel} write-1 and write-2 guards never reach Python after a write`, () => {
    const [pre, oracleBox, w1Post, w2Pre, w2Post] = [
      sandbox("r"),
      sandbox("r"),
      sandbox("r"),
      sandbox("r"),
      sandbox("r"),
    ];
    try {
      const preSpec = setupDispatch(pre, finalReview);
      const oracleSpec = setupDispatch(oracleBox, finalReview);
      const w1Spec = setupDispatch(w1Post, finalReview);
      const w2PreSpec = setupDispatch(w2Pre, finalReview);
      const w2PostSpec = setupDispatch(w2Post, finalReview);

      const expected = runOracle(oracleBox, oracleSpec.args);
      const preRes = runWithHook(pre, preSpec.args, {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        FAULT_MODE: "pre-lock",
      });
      assert.deepEqual([preRes.status, preRes.stdout], [expected.status, expected.stdout]);

      const w1Res = runWithHook(w1Post, w1Spec.args, { FAULT_MODE: "write1-post-close" });
      const actLine = assertGuardStopped(w1Res, w1Post, `tail -n 5 ${w1Spec.ledger}`);
      const w1Rows = readFileSync(w1Spec.ledger, "utf8")
        .split("\n")
        .filter((line) => line !== "");
      assert.equal(w1Rows.length, finalReview ? 7 : 2);
      runActionCheck(actLine, '"worker_run":"run-1"', cleanEnv(w1Post));

      const w2PreRes = runWithHook(w2Pre, w2PreSpec.args, { FAULT_MODE: "write2-pre-lock" });
      assert.equal(w2PreRes.status, 1, w2PreRes.stderr);
      assert.equal(existsSync(`${w2Pre.record}.args`), false, "Python must not run after write-1");
      assert.equal(w2PreRes.stdout.includes("dispatch-check: ok"), true, w2PreRes.stdout);
      assert.equal(
        w2PreRes.stdout.includes("action: restore ledger access and rerun the same check"),
        true,
        w2PreRes.stdout,
      );
      const w2PreRows = readFileSync(w2PreSpec.ledger, "utf8")
        .split("\n")
        .filter((line) => line !== "");
      assert.equal(w2PreRows.length, finalReview ? 7 : 2);

      const w2PostRes = runWithHook(w2Post, w2PostSpec.args, { FAULT_MODE: "write2-post-write" });
      assert.equal(w2PostRes.status, 1, w2PostRes.stderr);
      assert.equal(existsSync(`${w2Post.record}.args`), false, "Python must not run after write-2");
      assert.equal(w2PostRes.stdout.includes("dispatch-check: ok"), true, w2PostRes.stdout);
      assert.equal(
        w2PostRes.stdout.includes("action: restore ledger access and rerun the same check"),
        true,
        w2PostRes.stdout,
      );
      const w2PostRows = readFileSync(w2PostSpec.ledger, "utf8")
        .split("\n")
        .filter((line) => line !== "");
      assert.equal(w2PostRows.length, finalReview ? 8 : 3);
    } finally {
      for (const box of [pre, oracleBox, w1Post, w2Pre, w2Post]) box.done();
    }
  });
}

await test("verdict-write never calls deferNow, guardDefer stays clean, and dispatch-check stays out of shadow FORMS", () => {
  const verdictWrite = readFileSync(
    new URL("../commands-dispatch/verdict-write.ts", import.meta.url),
    "utf8",
  );
  assert.equal(verdictWrite.includes("deferNow"), false);
  for (const args of [
    ["dispatch-check"],
    ["dispatch-check", "--help"],
    ["dispatch-check", "--ref", DISPATCH_REF, "--selection", "sel-1"],
    ["dispatch-check", "--ref", DISPATCH_REF, "--selection", "sel-1", "--final-review"],
  ]) {
    assert.equal(
      due({ XDG_STATE_HOME: "/nonexistent", AO_ENGINE_SHADOW: "1" }, args, "/nonexistent", () => 0),
      undefined,
      args.join(" "),
    );
  }
  const box = sandbox("r");
  try {
    const spec = setupDispatch(box, true);
    const actual = guardDefer(spec.args, () =>
      runDispatchCheck(spec.args.slice(1), {
        cwd: box.cwd,
        assetsPath: join(box.home, ".config/agent-orchestration/assets.yaml"),
        repoRoot: box.cwd,
        env: cleanEnv(box),
      }),
    );
    assert.equal(actual.status, "handled");
    assert.equal(actual.exitCode, 0);
  } finally {
    box.done();
  }
});
