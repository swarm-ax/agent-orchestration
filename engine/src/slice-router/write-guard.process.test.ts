import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  assertGuardStopped,
  cleanEnv,
  cli,
  NOW,
  PAUSE_PLAN_TEXT,
  PLAN_TEXT,
  runActionCheck,
  runCli,
  runOracle,
  sandbox,
  type Box,
} from "./write-guard-harness.process.test.ts";

const CLAIM_ID = pythonRegex(String.raw`--claim [0-9a-f]{32}`, "g");
const TOKEN_LINE = pythonRegex(String.raw`^token: (.+)$`, "m");
const CLOSED_PLAN_TEXT = PLAN_TEXT.replace(
  "Owner thread: t-1\n",
  "Owner thread: t-1\n<!-- orch:closed 2026-01-02T03:04:05+00:00 -->\n",
);
const DISPATCH_REF = "github.com/o/r#12";
const DISPATCH_RUNG = "claude:claude-opus-5-5@high";
const DISPATCH_ASSETS =
  "version: 1\npreferences:\n  runtime:\n    engine: ts\n  pay_per_use: never\n" +
  "  approved_emergency: [codex:*]\nproviders:\n  - id: claude\n    models: [claude-opus-5-5]\n";
const DISPATCH_RECEIPT = JSON.stringify({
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
  ref_identity: {
    version: 1,
    authority: "github.com",
    repo_path: "o/r",
    kind: "pr",
    item_id: "12",
    proof: { fetch: "github.com/o/r" },
  },
  task_shape: "x",
  quota_reason_mask: 0,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "0".repeat(32),
});

const PLAN_CASES: readonly { name: string; text?: string; args: string[]; content: string }[] = [
  {
    name: "item",
    args: ["item", "p.md", "a", "--note", "guard-note", "--now", NOW],
    content: "guard-note",
  },
  {
    name: "decide",
    args: ["decide", "p.md", "b", "picked option", "--now", NOW],
    content: "picked option",
  },
  {
    name: "pause",
    text: PAUSE_PLAN_TEXT,
    args: ["pause", "--plan", "p.md", "--reason", "waiting"],
    content: "waiting",
  },
  {
    name: "resume",
    text: PAUSE_PLAN_TEXT.replace(
      "Owner thread: t-1\n",
      'Owner thread: t-1\n<!-- orch:paused {"plan": "waiting"} -->\n',
    ),
    args: ["resume", "--plan", "p.md"],
    content: "Owner thread: t-1",
  },
  {
    name: "plan close",
    args: ["plan", "close", "p.md", "--note", "all done", "--now", NOW],
    content: "orch:closed",
  },
  {
    name: "plan reopen",
    text: CLOSED_PLAN_TEXT,
    args: ["plan", "reopen", "p.md"],
    content: "Owner thread: t-1",
  },
];

for (const writer of PLAN_CASES) {
  await test(`plan writer (${writer.name}): pre-write fault defers to Python, post-write stops`, () => {
    const [pre, oracleBox, post] = [sandbox(), sandbox(), sandbox()];
    try {
      for (const b of [pre, oracleBox, post])
        writeFileSync(join(b.cwd, "p.md"), writer.text ?? PLAN_TEXT);
      const expected = runOracle(oracleBox, writer.args);
      const preRes = runCli(pre, writer.args, {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        FAULT_MODE: "pre-lock",
      });
      assert.deepEqual([preRes.status, preRes.stdout], [expected.status, expected.stdout]);
      const postRes = runCli(post, writer.args, { FAULT_MODE: "post-close" });
      const actLine = assertGuardStopped(postRes, post, `cat ${join(post.cwd, "p.md")}`);
      runActionCheck(actLine, writer.content, cleanEnv(post));
    } finally {
      pre.done();
      oracleBox.done();
      post.done();
    }
  });
}

await test("dispatch-check writer: pre-write fault defers to Python, post-write stops without duplicate row", () => {
  const args = [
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
  ];
  const setup = (box: Box) => {
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: box.cwd, encoding: "utf8" }).status, 0);
    assert.equal(
      spawnSync("git", ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: box.cwd })
        .status,
      0,
    );
    const cfg = join(box.home, ".config/agent-orchestration");
    const ledger = join(cfg, "ledger.jsonl");
    writeFileSync(join(cfg, "assets.yaml"), DISPATCH_ASSETS);
    writeFileSync(ledger, `${DISPATCH_RECEIPT}\n`);
    return ledger;
  };
  const [pre, oracleBox, post] = [sandbox("r"), sandbox("r"), sandbox("r")];
  try {
    setup(pre);
    setup(oracleBox);
    const postLedger = setup(post);
    const expected = runOracle(oracleBox, args);
    const preRes = runCli(pre, args, {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      FAULT_MODE: "pre-lock",
    });
    assert.deepEqual([preRes.status, preRes.stdout], [expected.status, expected.stdout]);
    const postRes = runCli(post, args, { FAULT_MODE: "post-close" });
    const actLine = assertGuardStopped(postRes, post, `tail -n 5 ${postLedger}`);
    const rows = readFileSync(postLedger, "utf8")
      .split("\n")
      .filter((line) => line !== "");
    assert.equal(rows.length, 2, "only one bound row added, no duplicate from Python");
    runActionCheck(actLine, '"worker_run":"run-1"', cleanEnv(post));
  } finally {
    pre.done();
    oracleBox.done();
    post.done();
  }
});

await test("ledger rotation writer (log & retro): pre-write fault defers, post-rotate stops", () => {
  const setup = (box: Box, retro: boolean) => {
    const cfg = join(box.home, ".config/agent-orchestration");
    const assetsPath = join(cfg, "assets.yaml");
    const ledger = join(cfg, "ledger.jsonl");
    writeFileSync(
      assetsPath,
      "preferences:\n  runtime:\n    engine: ts\n  ledger:\n    rotate_bytes: 10\n",
    );
    writeFileSync(ledger, '{"event":"select","ts":"2026-01-01T00:00:00+00:00"}\n');
    const args = retro
      ? ["log", "--event", "retro", "--repo", "r", "--phase", "start", "--now", NOW]
      : ["log", "--event", "revert", "--repo", "r", "--ref", "item-1", "--now", NOW];
    return { assetsPath, ledger, args };
  };
  for (const retro of [false, true]) {
    const [pre, oracleBox, post] = [sandbox(), sandbox(), sandbox()];
    try {
      const [preSpec, oracleSpec, postSpec] = [
        setup(pre, retro),
        setup(oracleBox, retro),
        setup(post, retro),
      ];
      const expected = runOracle(oracleBox, oracleSpec.args, {
        AGENT_ORCHESTRATION_ASSETS: oracleSpec.assetsPath,
      });
      const preRes = runCli(pre, preSpec.args, {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        AGENT_ORCHESTRATION_ASSETS: preSpec.assetsPath,
        FAULT_MODE: "pre-lock",
      });
      const maskClaim = (text: string) => text.replaceAll(CLAIM_ID, "--claim <id>");
      assert.deepEqual(
        [preRes.status, maskClaim(preRes.stdout)],
        [expected.status, maskClaim(expected.stdout)],
      );
      const postRes = runCli(post, postSpec.args, {
        AGENT_ORCHESTRATION_ASSETS: postSpec.assetsPath,
        FAULT_MODE: "post-rotate",
      });
      const archive = `${postSpec.ledger}.archive-0000000000000001`;
      const actLine = assertGuardStopped(postRes, post, `tail -n 5 ${archive}`);
      assert.equal(existsSync(archive), true, "archive rename landed");
      runActionCheck(actLine, '"event":"select"', cleanEnv(post));
    } finally {
      pre.done();
      oracleBox.done();
      post.done();
    }
  }
});

await test("tick writer: pre-write fault defers to Python, post-write stops", () => {
  const setup = (box: Box) => {
    const plansDir = join(box.cwd, "plans");
    mkdirSync(plansDir, { recursive: true });
    writeFileSync(join(plansDir, "p.md"), PLAN_TEXT);
    const snap = join(box.cwd, "snap.json");
    writeFileSync(snap, JSON.stringify({ threads: [{ id: "t-1", status: "running" }] }));
    return {
      state: join(plansDir, ".conversations.tick.json"),
      args: ["tick", "--plans-dir", plansDir, "--snapshot", snap, "--now", NOW],
    };
  };
  const [pre, oracleBox, post] = [sandbox(), sandbox(), sandbox()];
  try {
    const [preSpec, oracleSpec, postSpec] = [setup(pre), setup(oracleBox), setup(post)];
    const expected = runOracle(oracleBox, oracleSpec.args, { AO_HOST_ID: undefined });
    const preRes = runCli(pre, preSpec.args, {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      AO_HOST_ID: undefined,
      FAULT_MODE: "pre-read",
    });
    assert.deepEqual([preRes.status, preRes.stdout], [expected.status, expected.stdout]);
    const postRes = runCli(post, postSpec.args, {
      AO_HOST_ID: undefined,
      FAULT_MODE: "post-close",
    });
    const actLine = assertGuardStopped(postRes, post, `cat ${postSpec.state}`);
    runActionCheck(actLine, "{", cleanEnv(post));
  } finally {
    pre.done();
    oracleBox.done();
    post.done();
  }
});

await test("operator-turn writer (acquire & release): pre-write fault defers, post-write stops", () => {
  const [pre, oracleBox, postAcq, postRel] = [sandbox(), sandbox(), sandbox(), sandbox()];
  try {
    const stateDir = (box: Box) => join(box.cwd, "turns");
    const acqArgs = (box: Box) => [
      "operator-turn",
      "acquire",
      "--resource",
      "mainframe",
      "--owner",
      "agent-1",
      "--operation",
      "deploy",
      "--state-dir",
      stateDir(box),
      "--now",
      NOW,
    ];
    const expected = runOracle(oracleBox, acqArgs(oracleBox));
    const preRes = runCli(pre, acqArgs(pre), {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      FAULT_MODE: "pre-lock",
    });
    assert.equal(preRes.status, expected.status, preRes.stderr);
    assert.equal(preRes.stdout.includes("state: held"), true, preRes.stdout);
    const acqPost = runCli(postAcq, acqArgs(postAcq), { FAULT_MODE: "post-close" });
    assertGuardStopped(
      acqPost,
      postAcq,
      `orch.py operator-turn status --resource mainframe --state-dir ${stateDir(postAcq)}`,
    );

    const cleanAcq = runCli(postRel, acqArgs(postRel), {}, false);
    assert.equal(cleanAcq.status, 0, cleanAcq.stderr);
    const token = TOKEN_LINE.exec(cleanAcq.stdout)?.[1] ?? "";
    assert.notEqual(token, "", cleanAcq.stdout);
    // base64url tokens start with '-' 1/64 of the time; inline --token intentionally defers to
    // argparse on dash-prefixed values (ops/argv.ts), so pass the token via --token-file.
    const tokenFile = join(postRel.dir, "token");
    writeFileSync(tokenFile, token, { mode: 0o600 });
    const relArgs = [
      "operator-turn",
      "release",
      "--resource",
      "mainframe",
      "--token-file",
      tokenFile,
      "--state-dir",
      stateDir(postRel),
      "--now",
      NOW,
    ];
    const relPost = runCli(postRel, relArgs, { FAULT_MODE: "post-close" });
    assertGuardStopped(
      relPost,
      postRel,
      `orch.py operator-turn status --resource mainframe --state-dir ${stateDir(postRel)}`,
    );
  } finally {
    pre.done();
    oracleBox.done();
    postAcq.done();
    postRel.done();
  }
});

await test("operator-turn release guard stops on dash-leading token via --token-file", () => {
  const box = sandbox();
  try {
    const stateDir = join(box.cwd, "turns");
    mkdirSync(stateDir, { recursive: true });
    const dashToken = "-dash-leading-token-0123456789ab";
    const stem = createHash("sha256").update("mainframe", "utf8").digest("hex").slice(0, 32);
    const lease = {
      owner: "agent-1",
      operation: "deploy",
      acquired_at: NOW,
      expires_at: "2026-03-02T12:15:00+00:00",
      fingerprint: null,
      token_sha256: createHash("sha256").update(dashToken, "utf8").digest("hex"),
    };
    writeFileSync(join(stateDir, `${stem}.json`), `${JSON.stringify(lease)}\n`, { mode: 0o600 });
    const tokenFile = join(box.dir, "token");
    writeFileSync(tokenFile, dashToken, { mode: 0o600 });
    const relPost = runCli(
      box,
      [
        "operator-turn",
        "release",
        "--resource",
        "mainframe",
        "--token-file",
        tokenFile,
        "--state-dir",
        stateDir,
        "--now",
        NOW,
      ],
      { FAULT_MODE: "post-close" },
    );
    assertGuardStopped(
      relPost,
      box,
      `orch.py operator-turn status --resource mainframe --state-dir ${stateDir}`,
    );
  } finally {
    box.done();
  }
});

await test("shadow/hybrid read-only run does not trip guard, and expected defer stays silent", () => {
  const box = sandbox();
  try {
    writeFileSync(join(box.cwd, "p.md"), PLAN_TEXT);
    const shadow = runCli(
      box,
      ["item", "ready", "p.md"],
      { AO_ENGINE: "hybrid", AO_ENGINE_SHADOW: "1", PATH: process.env.PATH ?? "/usr/bin:/bin" },
      false,
    );
    assert.equal(shadow.status, 0, shadow.stderr);
    assert.equal(shadow.stderr.includes("error:"), false, shadow.stderr);
    const deferred = runCli(
      box,
      ["plan", "close", "p.md", "--note", "x", "--now", "not-a-date"],
      {},
      false,
    );
    assert.deepEqual([deferred.status, deferred.stdout, deferred.stderr], [0, "bridge-ran\n", ""]);
    assert.equal(existsSync(`${box.record}.args`), true);
  } finally {
    box.done();
  }
});

await test("handler failed prints a once-a-day note on stderr, atomic across parallel calls", async () => {
  const box = sandbox();
  try {
    writeFileSync(join(box.cwd, "p.md"), PLAN_TEXT);
    const throwHook = join(box.dir, "throw-hook.mjs");
    writeFileSync(
      throwHook,
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
// Keep all subprocesses on the same UTC day, including when the test crosses midnight.
globalThis.Date = new Proxy(Date, {
  construct(target, args, newTarget) {
    return Reflect.construct(target, args.length ? args : ["2026-01-15T12:00:00Z"], newTarget);
  },
});
const realpath = fs.realpathSync;
fs.realpathSync = function (...args) {
  if (String(args[0]).endsWith("p.md")) throw new Error("boom before write");
  return realpath.apply(fs, args);
};
syncBuiltinESMExports();
`,
    );
    const spawnThrow = () =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--import", throwHook, cli, "item", "p.md", "a", "--note", "x", "--now", NOW],
          { cwd: box.cwd, env: cleanEnv(box), stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });
    const results = await Promise.all([spawnThrow(), spawnThrow(), spawnThrow(), spawnThrow()]);
    for (const res of results) assert.deepEqual([res.code, res.stdout], [0, "bridge-ran\n"]);
    const noted = results.filter((res) => res.stderr.includes("note:"));
    assert.equal(
      noted.length,
      1,
      `expected 1 note across parallel calls: ${JSON.stringify(results)}`,
    );
    const noteText = noted[0]?.stderr ?? "";
    assert.equal(noteText.includes("item"), true, noteText);
    assert.equal(noteText.includes("slice_overrides.item: python"), true, noteText);
    const stateDir = join(box.home, ".local/state/agent-orchestration/engine-calls");
    assert.equal(
      readdirSync(stateDir).some((name) => name.startsWith("engine-failed-")),
      true,
    );
  } finally {
    box.done();
  }
});
