import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { bridge } from "../dispatcher.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
type Step = {
  id: string;
  status: string;
  replayed?: boolean;
  output?: { action?: string; stdout?: string };
};
type Result = { ok: boolean; exitCode: number; haltedAt?: string; action?: string; steps: Step[] };

// Isolated home, assets, ledger and repository: the real `~/.config/agent-orchestration` is never read.
function lifecycle(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-pipe-lifecycle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
  };
  delete env.AO_PIPE;
  const git = (...args: string[]) => {
    const done = spawnSync(
      "git",
      [
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repo, encoding: "utf8" },
    );
    assert.equal(done.status, 0, done.stderr);
    return done.stdout.trim();
  };
  git("init");
  git("commit", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "feature.ts"), "export const feature = 1;\n");
  git("add", "feature.ts");
  git("commit", "-m", "head");
  const head = git("rev-parse", "HEAD");
  const assets = join(root, "assets.yaml");
  writeFileSync(
    assets,
    "version: 1\nproviders:\n  - id: claudeAgent\n    policy: normal\n    status: ok\n  - id: codex\n    policy: spend-first\n    status: ok\n",
  );
  writeFileSync(join(root, "brief.md"), "GOAL: Ship it.\n");
  writeFileSync(
    join(root, "a.launch.yaml"),
    "role: implementer\nbrief: brief.md\nrubric: {size: 1, uncertainty: 1, deps: 1, consequences: 1, verification: 1, coordination: 0}\nladder: auto\navailable: [codex:gpt-6.2-sol, claudeAgent:claude-opus-5-5]\n",
  );
  const report = (name: string, status: string) => {
    const path = join(root, name);
    writeFileSync(path, `STATUS: ${status}\nPR: https://github.com/o/r/pull/5\n`);
    return path;
  };
  report("report.txt", "DONE");
  let calls = 0;
  const pipe = (template: string, params: object, key?: string) => {
    calls++;
    const done = spawnSync(
      process.execPath,
      [cli, "pipe", template, "--params", JSON.stringify(params)].concat(
        key === undefined ? [] : ["--idempotency-key", key],
        ["--state-db", join(root, "state.db"), "--json"],
      ),
      { cwd: repo, encoding: "utf8", env },
    );
    const result = (done.stdout.trim() === "" ? { steps: [] } : JSON.parse(done.stdout)) as Result;
    return { status: done.status, stderr: done.stderr, result };
  };
  return { root, repo, env, base, head, assets, pipe, report, calls: () => calls };
}

void test("a PR lifecycle runs live in at most five pipe calls and keeps gate holds exact", (t) => {
  const { root, repo, env, base, head, assets, pipe, calls } = lifecycle(t);
  const dispatched = pipe(
    "@batch-dispatch",
    { items: [{ spec: join(root, "a.launch.yaml") }], assets, harness: "t3", "no-probe": true },
    "life-1",
  );
  assert.equal(dispatched.status, 0, dispatched.stderr);
  assert.deepEqual(
    dispatched.result.steps.map((s) => [s.id, s.status]),
    [["dispatch-0", "completed"]],
  );
  assert.ok(existsSync(join(root, "a.payload.json")));

  const impl = {
    ref: "PR-1",
    report: join(root, "report.txt"),
    base,
    head,
    "repo-dir": repo,
    assets,
    ledger: join(root, "ledger.jsonl"),
    implementer: "claude-opus-5-5",
    available: "claude:claude-opus-5-5,codex:gpt-6.2-sol",
    complexity: "standard",
    risk: "low",
  };
  const post = pipe("@post-impl", impl, "life-2");
  assert.equal(post.status, 0, post.stderr);
  assert.deepEqual(
    post.result.steps.map((s) => [s.id, s.status]),
    [
      ["handback", "completed"],
      ["scope", "completed"],
      ["select", "completed"],
    ],
  );
  // A conforming `STATUS: DONE` report is "review the delivery evidence"; that must advance.
  assert.ok(
    (post.result.steps[0]?.output?.action ?? "").startsWith(
      "action: review the delivery evidence for PR-1",
    ),
  );
  assert.ok((post.result.action ?? "").startsWith("action: dispatch reviewer"), post.result.action);
  assert.equal(post.result.steps.length, 3);
  assert.equal(post.result.steps[1]?.output?.action, "action: ok");

  // Retrying with the same key replays the recorded handback instead of running it again.
  const retry = pipe("@post-impl", impl, "life-2");
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(retry.result.steps[0]?.replayed, true);
  assert.deepEqual(retry.result.steps[0].output, post.result.steps[0]?.output);

  const review = {
    ref: "PR-1",
    risk: "low",
    result: "clean",
    "run-id": "review-1",
    base,
    head,
    evidence: ["unit:passed"],
    "repo-dir": repo,
    "repo-name": "demo",
    available: "claude:claude-opus-5-5",
    assets,
  };
  const landed = pipe("@post-review", review, "life-3");
  // The checkout has no remote, so the real land-check holds with exit 3 and the same action line.
  assert.equal(landed.status, 3, landed.stderr);
  assert.equal(landed.result.exitCode, 3);
  assert.equal(landed.result.haltedAt, "land");
  assert.deepEqual(
    landed.result.steps.map((s) => [s.id, s.status]),
    [
      ["review", "completed"],
      ["land", "held"],
    ],
  );
  const direct = spawnSync(
    "python3",
    ["-I", bridge, "--cli", "land-check", "--ref", "PR-1", "--risk", "low", "--repo-dir", repo]
      .concat(["--repo-name", "demo", "--base", base, "--head", head, "--assets", assets])
      .concat(["--available", "claude:claude-opus-5-5"]),
    { encoding: "utf8", env },
  );
  assert.equal(direct.status, 3, direct.stderr);
  const primitiveAction = direct.stdout
    .trim()
    .split("\n")
    .findLast((line) => line.startsWith("action:"));
  const [sentence = "", ...tail] = (primitiveAction ?? "").split(", then orch.py land-check");
  assert.ok(sentence.startsWith("action: add an origin remote"), primitiveAction);
  assert.equal(tail.length, 1);
  assert.ok((landed.result.action ?? "").startsWith(sentence), landed.result.action);

  assert.ok(calls() <= 5);
});

void test("live templates fail closed on bad params and honor the kill switch", (t) => {
  const { root, env, repo } = lifecycle(t);
  const hold = spawnSync(process.execPath, [cli, "pipe", "@post-impl", "--params", "{}"], {
    cwd: repo,
    encoding: "utf8",
    env: { ...env, AO_PIPE: "0" },
  });
  assert.equal(hold.status, 2);
  assert.ok(hold.stderr.includes("AO_PIPE=0"), hold.stderr);
  const bad = spawnSync(process.execPath, [cli, "pipe", "@post-review", "--params", "{}"], {
    cwd: repo,
    encoding: "utf8",
    env,
  });
  assert.equal(bad.status, 2);
  assert.ok(bad.stderr.includes("requires params: ref, risk, result"), bad.stderr);
  assert.equal(existsSync(join(root, "state.db")), false);
});

function postImplParams(f: ReturnType<typeof lifecycle>, over: Record<string, unknown> = {}) {
  return {
    ref: "PR-1",
    report: join(f.root, "report.txt"),
    base: f.base,
    expect: ["feature.ts"],
    "repo-dir": f.repo,
    assets: f.assets,
    ledger: join(f.root, "ledger.jsonl"),
    implementer: "claude-opus-5-5",
    available: "claude:claude-opus-5-5,codex:gpt-6.2-sol",
    complexity: "standard",
    risk: "low",
    ...over,
  };
}

void test("a reused key never replays a stale scope decision over a dirtied tree", (t) => {
  const f = lifecycle(t);
  const params = postImplParams(f);
  const clean = f.pipe("@post-impl", params, "dirty-1");
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.result.steps[1]?.output?.action, "action: ok");

  writeFileSync(join(f.repo, "package.json"), "{}\n");
  writeFileSync(join(f.repo, "stray.tmp"), "x\n");
  const dirty = f.pipe("@post-impl", params, "dirty-1");
  assert.equal(dirty.result.steps[0]?.replayed, true);
  assert.equal(dirty.status, 3, dirty.stderr);
  assert.equal(dirty.result.haltedAt, "select");
  assert.ok((dirty.result.action ?? "").startsWith("action: trim:"), dirty.result.action);
  assert.equal(dirty.result.steps[1]?.replayed, false);
  assert.equal(dirty.result.steps[2]?.status, "held");
});

void test("a handback that does not deliver stops the pipe with its own action and a non-zero exit", (t) => {
  const f = lifecycle(t);
  for (const status of ["BLOCKED", "INCOMPLETE"]) {
    const report = f.report(`${status}.txt`, status);
    const blocked = f.pipe("@post-impl", postImplParams(f, { report }), `stop-${status}`);
    assert.equal(blocked.status, 3, `${status}: ${blocked.stderr}`);
    assert.equal(blocked.result.ok, false);
    assert.equal(blocked.result.haltedAt, "scope");
    assert.ok((blocked.result.action ?? "").startsWith("action: "), blocked.result.action);
    assert.deepEqual(
      blocked.result.steps.map((s) => s.status),
      ["completed", "held", "skipped"],
    );
  }
});

void test("unsafe params and landing flags are refused before any step runs", (t) => {
  const f = lifecycle(t);
  const ledger = join(f.root, "ledger.jsonl");
  for (const over of [
    { paths: ["feature.ts", "--override", "claude:claude-opus-5-5@low", "--reason", "x"] },
    { expect: ["feature.ts", "--help"] },
    { base: false },
    { ref: ["a", "b"] },
  ]) {
    const refused = f.pipe("@post-impl", postImplParams(f, over), "unsafe");
    assert.equal(refused.status, 2, JSON.stringify(over));
    assert.ok(refused.stderr.includes("invalid values for"), refused.stderr);
  }
  const spec = join(f.root, "land.json");
  const batch = join(f.root, "land.jsonl");
  writeFileSync(
    spec,
    JSON.stringify({
      steps: [{ id: "land", operation: "land-check", args: { ref: "PR-1", oper: "merge" } }],
    }),
  );
  writeFileSync(
    batch,
    `${JSON.stringify({ id: "a", operation: "handback", args: { ref: "PR-1", report: "r.txt", ledger } })}\n` +
      `${JSON.stringify({ id: "b", operation: "land-check", args: { argv: ["--ref", "PR-1", "--risk", "low", "--recei", "r.json"] } })}\n`,
  );
  for (const args of [
    ["pipe", spec],
    ["pipe", "batch", "--file", batch],
  ]) {
    const done = spawnSync(process.execPath, [cli, ...args], {
      cwd: f.repo,
      encoding: "utf8",
      env: f.env,
    });
    assert.equal(done.status, 2, done.stderr);
    assert.ok(done.stderr.includes("cannot pass --"), done.stderr);
  }
  assert.equal(existsSync(ledger), false);
  assert.equal(existsSync(join(f.root, "state.db")), false);
});

void test("a verified orch-receipt report advances through scope and select", (t) => {
  const f = lifecycle(t);
  const receipt = {
    STATUS: "DONE",
    PR: null,
    HEAD: f.head,
    CHECKS: "",
    OBSTACLES: [],
    VERIFICATION: [],
    SUMMARY: "",
  };
  const report = join(f.root, "receipt.txt");
  writeFileSync(report, `STATUS: DONE\n\`\`\`orch-receipt\n${JSON.stringify(receipt)}\n\`\`\`\n`);
  // No key: with one, `orch.py handback` crashes on a receipt (`sys.stdout.buffer` on a StringIO).
  const done = f.pipe("@post-impl", postImplParams(f, { report }));
  assert.equal(done.status, 0, done.stderr + JSON.stringify(done.result.steps));
  assert.ok(
    (done.result.steps[0]?.output?.action ?? "").startsWith(
      "action: review the result (head matches checkout)",
    ),
  );
  assert.deepEqual(
    done.result.steps.map((s) => s.status),
    ["completed", "completed", "completed"],
  );
});
