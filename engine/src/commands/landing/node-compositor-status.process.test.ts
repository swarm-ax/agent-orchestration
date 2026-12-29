import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import {
  appendRow,
  cleanRow,
  makeAdapter,
  makeRepoFixture,
  runPy,
} from "./node-compositor-fixture.test.ts";

/** A confirmed merge's worktree advice under a harness overlay, as each caller sees it. */
function overlaidStatus(
  fx: ReturnType<typeof makeRepoFixture>,
  mergedArgs: readonly string[],
  env: Readonly<Record<string, string>>,
): void {
  const retire = "{preferences: {worktrees: {retire: off}}}";
  for (const settings of [
    "harnesses: {codex: {}}",
    `harnesses: {codex: ${retire}}`,
    `harnesses: {t3: ${retire}}`,
    `providers: [{id: pool, aliases: {codex: [p]}}]\nharnesses: {codex: ${retire}}`,
  ]) {
    writeFileSync(fx.assets, settings);
    for (const harness of ["", "codex"]) {
      const vars = { ...env, AGENT_ORCHESTRATION_HARNESS: harness };
      const python = runPy(mergedArgs, fx.repo, vars);
      assert.equal(python.exitCode, 0, python.stderr);
      assert.deepEqual(
        landCheckCmd(mergedArgs, { cwd: fx.repo, env: vars }),
        {
          status: "handled",
          ...python,
          stdout: python.stdout.replace("orch.py worktrees", "orch worktrees"),
        },
        settings + harness,
      );
    }
  }
}

void test("differential: --operation queue and --status with global provider aliases match Python", () => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Merge-queue: on\n");
  try {
    writeFileSync(fx.assets, "providers: [{id: pool, aliases: [shortcut]}]\n", { flag: "a" });
    const target = "github.com/org/demo#15";
    const range = JSON.stringify({
      repo: "github.com/org/demo",
      target,
      base: fx.base,
      base_ref: "main",
      head: fx.head,
      draft: false,
      merge_queue: true,
    });
    const adapter = makeAdapter(
      join(fx.dir, "q-adapter.py"),
      `op = req["operation"]\nif op == "read": print(${JSON.stringify(range)})\nelif op in ("queue", "status"): print('{"status":"pending"}')\nelse: sys.exit(2)`,
    );
    const row = cleanRow(target, fx.base, fx.head, "rev-15");
    const [pyL, tsL] = [join(fx.dir, "state/py-q.jsonl"), join(fx.dir, "state/ts-q.jsonl")];
    appendRow(pyL, row);
    appendRow(tsL, row);
    const [pyR, tsR] = [join(fx.dir, "py-q.json"), join(fx.dir, "ts-q.json")];
    const base = [
      "--ref",
      target,
      "--target",
      target,
      "--risk",
      "low",
      "--repo-dir",
      fx.repo,
      "--adapter",
      adapter,
      "--assets",
      fx.assets,
    ];

    assert.equal(
      runPy([...base, "--write-receipt", pyR, "--ledger", pyL], fx.repo, fx.env).exitCode,
      0,
    );
    const tsW = landCheckCmd([...base, "--write-receipt", tsR, "--ledger", tsL], {
      cwd: fx.repo,
      env: fx.env,
    });
    assert.equal(tsW.status, "handled");
    assert.equal(tsW.exitCode, 0);

    const pyQ = runPy(
      [...base, "--receipt", pyR, "--operation", "queue", "--ledger", pyL],
      fx.repo,
      fx.env,
    );
    const tsQ = landCheckCmd([...base, "--receipt", tsR, "--operation", "queue", "--ledger", tsL], {
      cwd: fx.repo,
      env: fx.env,
    });
    const norm = (s: string) => s.replaceAll("ts-q", "Q").replaceAll("py-q", "Q");
    assert.equal(tsQ.status, "handled");
    assert.equal(tsQ.exitCode, pyQ.exitCode);
    assert.equal(norm(tsQ.stdout), norm(pyQ.stdout));

    const stArgs = ["--status", ...base];
    const pyS = runPy([...stArgs, "--receipt", pyR], fx.repo, fx.env);
    const tsS = landCheckCmd([...stArgs, "--receipt", pyR], { cwd: fx.repo, env: fx.env });
    assert.equal(tsS.status, "handled");
    assert.equal(tsS.exitCode, pyS.exitCode);
    assert.equal(tsS.stdout, pyS.stdout);
    assert.equal(tsS.stderr, pyS.stderr);
    makeAdapter(adapter, `print('{"status":"merged","sha":"${fx.head}"}')`);
    const mergedArgs = [...stArgs, "--receipt", pyR, "--ledger", pyL];
    const env = { ...fx.env, AO_NO_DAEMON: "1" };
    const noLedger = [...stArgs, "--receipt", tsR];
    const pyStatus = runPy(noLedger, fx.repo, env);
    assert.equal(pyStatus.exitCode, 0);
    assert.deepEqual(landCheckCmd(noLedger, { cwd: fx.repo, env }), {
      status: "handled",
      ...pyStatus,
    });
    const merged = runPy(mergedArgs, fx.repo, env);
    assert.equal(merged.exitCode, 0, JSON.stringify(merged));
    assert.equal(existsSync(pyL + ".lineage.db"), false);
    assert.deepEqual(landCheckCmd(mergedArgs, { cwd: fx.repo, env }), {
      status: "handled",
      ...merged,
    });
    assert.equal(existsSync(pyL + ".lineage.db"), false);
    for (const [settings, reason] of [
      ["providers: [{id: pool, aliases: [invalid alias]}]", "an invalid provider alias"],
    ] as const) {
      writeFileSync(fx.assets, settings);
      assert.deepEqual(landCheckCmd([...stArgs, "--receipt", pyR], { cwd: fx.repo, env: fx.env }), {
        status: "defer",
        reason,
      });
    }
    overlaidStatus(fx, mergedArgs, env);
    writeFileSync(fx.assets, "providers: [{id: pool}, {id: POOL}]");
    const duplicate = runPy(mergedArgs, fx.repo, env);
    assert.equal(duplicate.exitCode, 0);
    assert.deepEqual(landCheckCmd(mergedArgs, { cwd: fx.repo, env }), {
      status: "handled",
      ...duplicate,
      stdout: duplicate.stdout.replace("orch.py worktrees", "orch worktrees"),
    });
    writeFileSync(fx.assets, "- invalid top-level assets\n");
    for (const status of ["pending", "removed", "not admitted", "failure"]) {
      const code = status === "failure" ? 3 : 0;
      makeAdapter(
        adapter,
        code ? "sys.exit(99)" : `print('{"status":"${status}","reason":"retry"}')`,
      );
      const args = [...stArgs, "--receipt", tsR];
      const expected = runPy(args, fx.repo, fx.env);
      assert.equal(expected.exitCode, code);
      assert.deepEqual(landCheckCmd(args, { cwd: fx.repo, env: fx.env }), {
        status: "handled",
        ...expected,
      });
    }
    makeAdapter(adapter, `print('{"status":"merged","sha":"${fx.head}"}')`);
    for (const invalid of ["- invalid\n", "just-a-string\n", null]) {
      rmSync(fx.assets);
      if (invalid === null) mkdirSync(fx.assets);
      else writeFileSync(fx.assets, invalid);
      const args = [...stArgs, "--receipt", tsR];
      const expected = runPy(args, fx.repo, fx.env);
      assert.equal(expected.exitCode, 1, JSON.stringify(expected));
      const files = () => ({
        names: new Set(readdirSync(fx.dir, { recursive: true, encoding: "utf8" })),
        ledger: readFileSync(tsL),
        receipt: readFileSync(tsR),
      });
      const before = files();
      const got = landCheckCmd(args, { cwd: fx.repo, env: fx.env });
      // The merge stands: unreadable assets cost the advice, never the exit code.
      assert.ok(got.status === "handled", JSON.stringify(got));
      assert.equal(got.exitCode, 0);
      assert.ok(got.stdout.endsWith("; inspect worktrees with orch worktrees\n"), got.stdout);
      assert.deepEqual(files(), before);
    }
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
