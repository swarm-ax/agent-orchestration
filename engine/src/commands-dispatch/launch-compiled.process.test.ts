import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { recentPathAntibodies } from "../brief-ledger.ts";
import { skillFile } from "../skill-dir.ts";
import { runLaunch } from "./launch.ts";

const inputs = "GOAL: Fix parser.\nCONTEXT / KNOWN FACTS: Quotes fail.\nVERIFICATION: Run tests.\n";
const spec = `role: implementer
title: prune cherry
repo: .
brief_inputs: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:gpt-6-2-sol]
workspace: { strategy: root }
`;
function box(t: test.TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "compiled-launch-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const state = join(cwd, ".config/agent-orchestration");
  mkdirSync(join(state, "plans"), { recursive: true });
  mkdirSync(join(cwd, ".agents"));
  writeFileSync(join(cwd, ".agents/orchestration.md"), "- Repo-name: orchard\n");
  const assetsPath = join(state, "assets.yaml");
  writeFileSync(
    assetsPath,
    `version: 1
providers:
  - id: codex
    status: ok
    groups:
      - name: g
        models: [gpt-6-2-sol]
        status: ok
        used_percent: 10
        resets_at: 2030-01-02T00:00:00+00:00
`,
  );
  writeFileSync(join(cwd, "brief.txt"), inputs);
  writeFileSync(join(cwd, "task.launch.yaml"), spec);
  const env = { HOME: cwd, PATH: process.env.PATH, _AO_HANDED_OFF: "1", LANG: "C.UTF-8" };
  return {
    cwd,
    env,
    assetsPath,
    repoRoot: cwd,
    file: join(state, "ledger.jsonl"),
    payload: join(cwd, "task.payload.json"),
  };
}
const review = {
  event: "review-round",
  repo: "orchard",
  ref: "old",
  ts: new Date().toISOString(),
  paths: ["src"],
  finding_classes: { security: 1, hang: 2 },
};
await test("active ledger projection matches bridge for empty, malformed, aliased and bounded history", (t) => {
  const { cwd, file, env } = box(t);
  const aliases = new Map([["old", "orchard"]]);
  const oracle = spawnSync(
    "python3",
    [
      "-c",
      `import sys,json
sys.path.insert(0,sys.argv[1])
import orch,orch_brief_bridge as b
for content in json.load(sys.stdin):
    if content is not None:
        with open("ledger.jsonl","w") as f: f.write(content)
    print(json.dumps([b.recent_path_antibodies(orch,"ledger.jsonl","orchard",aliases={"old":"orchard"},now_ms=1,limit=n) for n in [0,1,3,200]]))`,
      skillFile("scripts"),
    ],
    { cwd, env, encoding: "utf8", input: JSON.stringify(histories()) },
  );
  assert.equal(oracle.status, 0, oracle.stderr);
  const lines = oracle.stdout.trim().split("\n");
  for (const [i, content] of histories().entries()) {
    if (content !== null) writeFileSync(file, content);
    assert.deepEqual(
      [0, 1, 3, 200].map((limit) =>
        recentPathAntibodies({ file, aliases, repo: "orchard", nowMs: 1 }, limit),
      ),
      JSON.parse(lines[i] ?? ""),
    );
  }
});
function histories() {
  return [
    null,
    "",
    [
      "broken",
      "[]",
      JSON.stringify({ ...review, repo: "other" }),
      JSON.stringify({ ...review, ts: "bad" }),
      JSON.stringify({ ...review, repo: "old", paths: ["../skip", "./src/a", "src/b"] }),
      JSON.stringify({ ...review, ts: "2000-01-01" }),
    ].join("\n"),
  ];
}
for (const variant of [
  "empty",
  "findings",
  "invalid",
  "no paths",
  "aged",
  "codex",
  "subdirectory",
  "invalid acks",
  "text harness",
  "T3 coordinator",
  "Codex coordinator",
  "invalid coordinator",
]) {
  await test("compiled launch matches Python including payload and receipt: " + variant, (t) => {
    const ctx = box(t);
    const { cwd, file } = ctx;
    const env: Record<string, string | undefined> = { ...ctx.env, AO_ENGINE: "python" };
    const payload = variant === "text harness" ? join(cwd, "task.payload.txt") : ctx.payload;
    if (variant === "T3 coordinator" || variant === "invalid coordinator") {
      env.T3CODE_THREAD_ID = variant === "T3 coordinator" ? " thread-t3 " : "bad thread";
      env.CODEX_THREAD_ID = "thread-codex";
    }
    if (variant === "Codex coordinator") {
      env.T3CODE_THREAD_ID = "ignored-t3";
      env.CODEX_THREAD_ID = "thread-codex";
      env.AGENT_ORCHESTRATION_HARNESS = "codex";
    }
    if (variant === "subdirectory") {
      assert.equal(spawnSync("git", ["init", "-q"], { cwd, env }).status, 0);
      mkdirSync(join(cwd, "sub"));
      writeFileSync(join(cwd, "task.launch.yaml"), spec.replace("repo: .", "repo: sub"));
      writeFileSync(
        join(cwd, ".agents/orchestration.md"),
        "- Repo-name: orchard\n- Worker-self-review: full\n- Report-acks: true\n",
      );
    }
    if (variant === "invalid acks") {
      writeFileSync(
        join(cwd, ".agents/orchestration.md"),
        "- Repo-name: orchard\n- Report-acks: yes\n",
      );
      writeFileSync(ctx.assetsPath, "preferences:\n  report_acks: true\n", { flag: "a" });
    }
    const seed =
      variant === "aged"
        ? [
            { ...review, ts: "2000-01-01" },
            ...["a", "b", "c"].map((ref) => ({ ...review, ref, finding_classes: { hang: 1 } })),
          ]
            .map((row) => JSON.stringify(row) + "\n")
            .join("")
        : variant === "findings"
          ? JSON.stringify(review) + "\n"
          : "";
    writeFileSync(file, seed);
    if (variant === "invalid") writeFileSync(join(cwd, "brief.txt"), "GOAL: only\n");
    const args = ["task.launch.yaml"];
    if (variant !== "no paths") args.push("--paths", "./src/a.ts", "src/b.ts");
    if (variant === "codex") args.push("--harness", "codex");
    if (variant === "text harness") args.push("--harness", "gemini");
    if (variant === "no paths") {
      args.push("--ref", "task-a", "--phase", "prepare");
      writeFileSync(
        join(cwd, ".agents/orchestration.md"),
        "- Repo-name: orchard\n- Report-acks: true\n- Worker-self-review: full\n",
      );
    }
    const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
    assert.equal(py.status, variant === "invalid" ? 1 : 0, py.stdout + py.stderr);
    const read = () => (existsSync(payload) ? readFileSync(payload, "utf8") : undefined);
    const expected = read();
    const probeLock = ctx.assetsPath + ".lock.sqlite";
    const lockCreated = existsSync(probeLock);
    rmSync(probeLock, { force: true });
    const receipt = () =>
      JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1) ?? "") as Record<
        string,
        unknown
      >;
    const prior = expected === undefined ? undefined : receipt();
    if (prior) t.mock.timers.enable({ apis: ["Date"], now: Date.parse(String(prior.ts)) });
    rmSync(payload, { force: true });
    writeFileSync(file, seed);
    const result = runLaunch(args, { ...ctx, env });
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, py.status);
    assert.equal(result.stderr, py.stderr);
    if (prior) {
      const actual = receipt();
      assert.equal(typeof actual.run_id, "string");
      assert.equal(
        result.stdout,
        py.stdout.replaceAll(String(prior.run_id), String(actual.run_id)),
      );
      for (const row of [prior, actual])
        for (const key of ["run_id", "ts", "idempotency_key"]) delete row[key];
      assert.deepEqual(actual, prior);
      assert.equal(
        expected?.includes("PATH ANTIBODIES:"),
        variant === "findings" || variant === "aged",
      );
      if (variant === "aged") assert.ok(!expected.includes("from old"));
    } else assert.equal(result.stdout, py.stdout);
    assert.equal(read(), expected);
    assert.equal(existsSync(probeLock), lockCreated, "assets probe lock");
  });
}
await test("unsupported compiled shapes defer before payload or receipt", (t) => {
  const ctx = box(t);
  for (const flags of [
    ["--run-id", "custom"],
    ["--parent", "invalid parent"],
  ]) {
    const result = runLaunch(["task.launch.yaml", ...flags], ctx);
    assert.equal(result.status, "defer");
    assert.ok(result.reason);
    assert.ok(!existsSync(ctx.payload) && !existsSync(ctx.file));
  }
});

await test("an unsupported ledger timestamp defers without publishing a payload", (t) => {
  const ctx = box(t);
  const seed = JSON.stringify({ ...review, ts: "2026-W04-1" }) + "\n";
  writeFileSync(ctx.file, seed);
  const result = runLaunch(["task.launch.yaml", "--paths", "src"], ctx);
  assert.deepEqual(result, { status: "defer", reason: "ledger timestamp needs Python" });
  assert.equal(existsSync(ctx.payload), false);
  assert.equal(readFileSync(ctx.file, "utf8"), seed);
});

await test("invalid paths precede a missing dispatchable offer", (t) => {
  const ctx = box(t);
  const { cwd, env } = ctx;
  writeFileSync(join(cwd, "task.launch.yaml"), spec.replace("codex:gpt-6-2-sol", "codex:absent"));
  const args = ["task.launch.yaml", "--paths", "../outside"];
  const py = spawnSync("python3", [skillFile("scripts/orch.py"), "launch", ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  assert.equal(py.status, 1, py.stdout + py.stderr);
  assert.ok(py.stdout.includes("replace the --paths entry"), py.stdout);
  assert.deepEqual(runLaunch(args, ctx), {
    status: "handled",
    exitCode: py.status,
    stdout: py.stdout,
    stderr: py.stderr,
  });
  assert.ok(!existsSync(ctx.payload) && !existsSync(ctx.file));
});
