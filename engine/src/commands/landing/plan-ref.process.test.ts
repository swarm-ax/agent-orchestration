// `land-check --plan-ref` belongs to Python: the engine defers before it locks, records or reads the forge.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
} from "./node-compositor-fixture.test.ts";

const cli = new URL("../../cli.ts", import.meta.url).pathname;
const target = "github.com/org/demo#7";
const plan = "plan-x";

function fixture(t: TestContext) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { dir, repo, base, head, assets } = fx;
  const [bin, work] = [join(dir, "bin"), join(dir, "work")];
  mkdirSync(bin);
  const seen = join(dir, "handoff.txt");
  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
    env: fx.env,
  }).stdout.trim();
  // Records the working files when the engine first hands the command to Python.
  const shim = `#!/bin/sh\n[ -e '${seen}' ] || (cd '${work}' && grep -r '' . | sort) > '${seen}'\n`;
  writeFileSync(join(bin, "python3"), `${shim}exec '${python}' "$@"\n`);
  chmodSync(join(bin, "python3"), 0o755);
  const live = { repo: "github.com/org/demo", target, base, head, base_ref: "main" };
  const calls = join(dir, "calls");
  const adapter = makeAdapter(
    join(dir, "adapter"),
    `open(${JSON.stringify(calls)}, "a").write("x")\nprint(${JSON.stringify(JSON.stringify(live))})`,
  );
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify(live));
  const [ledger, receipt] = [join(work, "ledger.jsonl"), join(work, "receipt.json")];
  const env = { ...fx.env, AO_ENGINE_SHADOW: "0", AO_NO_DAEMON: "1", LANG: "C.UTF-8" };
  const files = () =>
    readdirSync(work, { recursive: true, encoding: "utf8" })
      .sort()
      .map((name) => [name, readFileSync(join(work, name), "utf8")] as const);
  function reset() {
    rmSync(work, { recursive: true, force: true });
    rmSync(seen, { force: true });
    rmSync(calls, { force: true });
    mkdirSync(work);
    const row = { repo: "demo", ref: plan, base, head, ts: "2026-12-25T09:00:00Z" };
    appendRow(ledger, { ...row, event: "implementation", model: "gpt-5.4", role: "implementer" });
    appendRow(ledger, cleanRow(plan, base, head, "review-plan"));
  }
  const options = `--ref ${target} --target ${target} --repo ${repo} --risk low`.split(" ");
  const paths = ["--ledger", ledger, "--assets", assets, "--write-receipt", receipt];
  const args = (ref: string, source: readonly string[]) =>
    ["land-check"].concat(options, paths, source, `--plan-ref=${ref}`);
  const run = (mode: "ts" | "python", argv: readonly string[]) => {
    reset();
    const before = files();
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...argv], {
      cwd: repo,
      encoding: "utf8",
      input: "",
      timeout: 60_000,
      env: { ...env, AO_ENGINE: mode, PATH: `${bin}:${fx.env["PATH"] ?? ""}` },
    });
    return {
      before,
      status,
      stdout,
      stderr,
      landed: files().some(([name]) => name === "receipt.json"),
    };
  };
  return {
    args,
    env,
    files,
    reset,
    repo,
    run,
    calls,
    seen,
    live: ["--adapter", adapter],
    file: ["--forge-state", state],
  };
}

for (const [name, ref, source, code, text] of [
  ["a reviewed plan lands", plan, "live", 0, "action: "],
  ["another plan holds", "plan-y", "live", 3, `--plan-ref ${plan}`],
  ["an empty label holds", "", "live", 3, "--plan-ref"],
  ["a forge label holds", target, "live", 3, "--plan-ref"],
  ["a forge state file holds", plan, "file", 3, "--plan-ref"],
] as const) {
  void test(`land-check --plan-ref defers before any write: ${name}`, (t) => {
    const fx = fixture(t);
    const argv = fx.args(ref, fx[source]);
    fx.reset();
    const before = fx.files();
    const direct = landCheckCmd(argv, { cwd: fx.repo, env: fx.env });
    assert.deepEqual(direct, { status: "defer", reason: "--plan-ref is not ported" });
    assert.deepEqual(fx.files(), before);
    assert.ok(!existsSync(fx.calls), "the engine read the forge");

    const ts = fx.run("ts", argv);
    // The ledger is the only file at the handoff: no reviews.lock.sqlite, admission file or receipt.
    const rows = (before[0]?.[1] ?? "").split("\n").filter((line) => line !== "");
    assert.deepEqual(
      readFileSync(fx.seen, "utf8").trimEnd().split("\n").sort(),
      rows.map((line) => `./ledger.jsonl:${line}`).sort(),
    );
    const python = fx.run("python", argv);
    assert.deepEqual(ts, python);
    assert.equal(python.status, code, python.stdout + python.stderr);
    assert.ok(python.stdout.includes(text), python.stdout);
    assert.equal(python.landed, code === 0);
  });
}
