import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { appendRow, cleanRow } from "../commands/landing/node-compositor-fixture.test.ts";
import {
  fx,
  state,
  ledger,
  store,
  assets,
  env,
  cli,
  gates,
  request,
  type Request,
  child,
  rpc,
  dispatchArgs,
  read,
  framed,
} from "./rpc-gates-fixture.fixture.ts";

const workerDir = join(state, "worker");
const catalog = read(join(import.meta.dirname, "../../../skills/agent-orchestration/catalog.yaml"));
const review = [
  "--ref",
  "beds",
  "--run-id",
  "rev-1",
  "--reviewer",
  "claude:claude-opus-5-5@high",
  "--implementer",
  "codex:gpt-6-2-sol@high",
  "--evidence",
  "ok",
  "--base",
  fx.base,
  "--head",
  fx.head,
];

// Start every implementation from the same ledger, so a replay cannot mask a wrong read.
async function compare(req: Request, TZ = "Pacific/Auckland", extra = {}, cwd = fx.repo) {
  mkdirSync(workerDir, { recursive: true });
  const files = readdirSync(workerDir);
  const before = read(ledger);
  const reset = () => {
    rmSync(store, { recursive: true, force: true });
    writeFileSync(ledger, before);
  };
  const workerTZ = TZ === "UTC" ? "Pacific/Auckland" : "UTC";
  const vars = { ...env, TZ, ...extra };
  const frame = (python: boolean) => framed(req, workerTZ, TZ, python, extra, cwd);
  const oracle = frame(true);
  reset();
  const direct = spawnSync(process.execPath, [cli, req.params.command, ...req.params.argv], {
    cwd,
    env: { ...vars, PATH: fx.env.PATH, AO_ENGINE: "ts" },
    timeout: PROCESS_HANG_TIMEOUT_MS,
    encoding: "utf8",
  });
  assert.deepEqual(
    {
      jsonrpc: "2.0",
      id: 1,
      result: { status: direct.status, stdout: direct.stdout, stderr: direct.stderr },
    },
    oracle,
  );
  reset();
  // The ladder needs Python when no offer meets its tier.
  const fallback = req.params.argv.includes("orchestrator") && TZ === "UTC";
  assert.deepEqual(frame(false), fallback ? { status: "defer" } : oracle);
  if (fallback) {
    assert.equal(existsSync(store), false);
    assert.equal(read(ledger), before);
    const result = spawnSync(process.execPath, [cli, "--rpc"], {
      env: { ...vars, PATH: fx.env.PATH },
      input: JSON.stringify(req),
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout) as unknown, oracle);
  }
  const rows = read(ledger);
  reset();
  const saved = process.env.TZ;
  try {
    process.chdir(workerDir);
    process.env.TZ = workerTZ;
    assert.deepEqual(await rpc(req, vars, cwd), fallback ? undefined : oracle);
    if (fallback) assert.equal(existsSync(store), false);
    assert.deepEqual(readdirSync(workerDir), files);
  } finally {
    process.chdir(fx.repo);
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
  return { oracle, rows };
}

for (const role of ["implementer", "reviewer", "orchestrator"])
  for (const TZ of ["UTC", "Pacific/Auckland"])
    void test(role + " select uses caller reset in " + TZ, async () => {
      const reset = new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 19);
      writeFileSync(
        fx.assets,
        assets.replace("status: ok", "status: exhausted, resets_at: " + reset),
      );
      const args = gates.select.slice(0, -4);
      args[3] = role;
      if (role === "orchestrator") args.splice(4, 4, "--coordination", "1");
      if (role === "reviewer") args.push("--implementer", "claude-opus-5-5");
      const { oracle } = await compare(request("select", args), TZ);
      assert.partialDeepStrictEqual(oracle, { result: { status: TZ === "UTC" ? 4 : 0 } });
    });
void test("dispatch-check uses caller TZ", async () => {
  const { rows } = await compare(request("dispatch-check", dispatchArgs()));
  assert.ok(rows.includes("+12:00") || rows.includes("+13:00"));
});
for (const flag of ["--self", "--text-only"])
  void test(flag + " uses caller ledger, assets and repo", async () => {
    const args = [flag, "--ref", "beds"];
    if (flag === "--self")
      args.push(
        "--ledger",
        "state/ledger.jsonl",
        "--repo-dir",
        "checkout",
        "--assets",
        "state/assets.yaml",
        "--run-id",
        "round-a",
      );
    const { rows, oracle } = await compare(
      request("review-round", args),
      "Pacific/Auckland",
      { AGENT_ORCHESTRATION_ASSETS: "state/assets.yaml" },
      fx.dir,
    );
    assert.partialDeepStrictEqual(oracle, { result: { status: 0 } });
    if (flag === "--self") assert.ok(rows.includes("round-a"));
  });
void test("a stale clean worker report cannot certify the caller's regression", async () => {
  mkdirSync(workerDir);
  const report =
    "VERDICT: regression\nFINDINGS: regression-vs-base=1 security=0 data-loss=0 follow-up=0 accepted-risk=0 false-pass=0 hang=0 ci-fail=0 other=0\n";
  writeFileSync(
    join(workerDir, "report.md"),
    report.replace("regression", "clean").replace("=1", "=0"),
  );
  writeFileSync(join(fx.repo, "report.md"), report + "ITEMS: F1:regression-vs-base:real\n");
  const { rows } = await compare(
    request("review-round", [...review, "--from-report", "report.md"]),
  );
  assert.ok(rows.includes('"result":"regression"'));
});
for (const command of ["review-round", "land-check"])
  void test(command + " reads the caller's relative catalog", async () => {
    mkdirSync(workerDir);
    writeFileSync(join(workerDir, "cat.yaml"), catalog);
    writeFileSync(
      join(fx.repo, "cat.yaml"),
      catalog.replace(
        "name: Claude Opus 5.5\n    family: anthropic",
        "name: Claude Opus 5.5\n    family: openai",
      ),
    );
    const args =
      command === "review-round"
        ? [...review, "--result", "clean"]
        : gates["land-check"].map((x) => (x === "low" ? "high" : x));
    if (command === "land-check") {
      writeFileSync(fx.assets, assets.replace("high_risk: false", "high_risk: true"));
      const ref = "github.com/org/demo#15";
      appendRow(ledger, {
        event: "implementation",
        base: fx.base,
        head: fx.head,
        role: "implementer",
        provider: "codex",
        model: "gpt-6-2-sol",
        family: "openai",
        effort: "high",
        ref,
        repo: "demo",
        risk: "high",
      });
      appendRow(ledger, {
        ...cleanRow(ref, fx.base, fx.head, "first"),
        role: "reviewer",
        provider: "claude",
        model: "claude-opus-5-5",
        family: "anthropic",
        effort: "high",
        author_family: "openai",
        implementer: "gpt-6-2-sol",
      });
      const baseline = request(
        command,
        [...args, "--catalog", join(workerDir, "cat.yaml")],
        "control",
      );
      assert.partialDeepStrictEqual(child(baseline, true), { result: { status: 0 } });
      rmSync(store, { recursive: true, force: true });
    }
    const { oracle, rows } = await compare(request(command, [...args, "--catalog", "cat.yaml"]));
    if (command === "review-round") assert.ok(rows.includes("same-family"));
    else {
      assert.partialDeepStrictEqual(oracle, { result: { status: 3 } });
      assert.ok(JSON.stringify(oracle).includes("select --role reviewer"));
    }
  });
