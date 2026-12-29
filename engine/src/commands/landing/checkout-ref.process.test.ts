import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { git, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const root = resolve(import.meta.dirname, "../../../..");
const cli = join(root, "engine/src/cli.ts");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const catalog = join(root, "tests/fixtures/behaviour/inputs/catalog.yaml");
const now = "2026-12-25T10:00:00+00:00";
const ref = "github.com/o/r#1";
const actions = (out: string) => out.split("\n").filter((line) => line.startsWith("action: "));

void test("targetless land-check keeps the review label across conflict recovery", (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
  const { repo, dir, base, assets } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...fx.env, AO_NO_DAEMON: "1", AO_LEDGER_INDEX: "0" };
  const runGit = (...args: string[]) => git(repo, args);
  const ledger = join(dir, "ledger.jsonl");
  const common = [
    "--ref",
    ref,
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--catalog",
    catalog,
    "--now",
    now,
  ];
  const author = ["--author", "pool-a:engine-a@high", "--author-role", "orchestrator"];
  const py = (command: string, args: string[]) => {
    const result = spawnSync("python3", [orch, command, ...args, ...common], {
      cwd: repo,
      env: { ...env, AO_ENGINE: "python", _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };

  runGit("remote", "set-url", "origin", "https://github.com/o/r.git");
  writeFileSync(join(repo, "README.md"), "feature\n");
  runGit("commit", "-qam", "feature edits shared file");
  const head = runGit("rev-parse", "HEAD");
  const scope = (b: string, h: string) => py("scope", ["--base", b, "--head", h, ...author]);
  scope(base, head);
  py("review-round", [
    "--base",
    base,
    "--head",
    head,
    "--run-id",
    "initial",
    "--result",
    "clean",
    "--reviewer",
    "pool-b:engine-b@high",
    "--implementer",
    "engine-a",
    "--evidence",
    "checks:green",
  ]);

  writeFileSync(join(repo, "README.md"), "further feature edit\n");
  runGit("commit", "-qam", "change after review");
  const changed = runGit("rev-parse", "HEAD");
  const linearArgs = ["--base", base, "--head", changed, "--risk", "low", ...common];
  compare(linearArgs);
  const binary = process.env.AO_TEST_NATIVE_BIN;
  if (binary !== undefined) {
    const before = readFileSync(ledger, "utf8");
    const native = spawnSync(binary, ["land-check", ...linearArgs], {
      cwd: repo,
      env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" },
      encoding: "utf8",
    });
    assert.equal(native.status, 3, native.stdout + native.stderr);
    assert.ok(native.stdout.includes(`--ref '${ref}'`), native.stdout);
    const written = readFileSync(ledger, "utf8").slice(before.length);
    const friction = written.split("\n").find((line) => line.startsWith('{"event":"friction",'));
    assert.ok(friction?.includes(`"ref":"${ref}"`) === true, written);
    writeFileSync(ledger, before);
    rmSync(ledger + ".gates.json", { force: true });
  }
  runGit("reset", "--hard", head);

  runGit("checkout", "-q", "main");
  writeFileSync(join(repo, "README.md"), "upstream\n");
  runGit("commit", "-qam", "upstream");
  const tip = runGit("rev-parse", "HEAD");
  runGit("update-ref", "refs/remotes/origin/main", tip);
  runGit("checkout", "-q", "feat");
  const merge = spawnSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "--no-ff", tip],
    { cwd: repo, env, encoding: "utf8" },
  );
  assert.equal(merge.status, 1, merge.stderr);
  assert.ok(merge.stdout.includes("CONFLICT"), merge.stdout);
  writeFileSync(join(repo, "README.md"), "feature and upstream\n");
  runGit("commit", "-qam", "resolve conflict");
  const merged = runGit("rev-parse", "HEAD");
  compare(["--base", tip, "--head", merged, "--risk", "low", ...common], "merge chain");

  function compare(args: string[], deferReason?: string) {
    const before = readFileSync(ledger, "utf8");
    const actual = runWithoutPython(() =>
      landCheckCmd(args, { cwd: repo, env: { ...env, AO_ALLOW_PYTHON: "0" } }),
    );
    let answer: { exitCode: number; stdout: string };
    if (deferReason === undefined) {
      assert.equal(actual.status, "handled", JSON.stringify(actual));
      answer = actual;
    } else {
      assert.deepEqual(actual, { status: "defer", reason: deferReason });
      assert.equal(readFileSync(ledger, "utf8"), before);
      const hybrid = spawnSync(process.execPath, [cli, "land-check", ...args], {
        cwd: repo,
        env: { ...env, AO_ENGINE: "hybrid", AO_PYTHON_CLI: orch, AO_ALLOW_PYTHON: "1" },
        encoding: "utf8",
      });
      answer = { exitCode: hybrid.status ?? -1, stdout: hybrid.stdout + hybrid.stderr };
    }
    const rows = () => readFileSync(ledger, "utf8").slice(before.length);
    const stable = (bytes: string) =>
      bytes.replaceAll(pythonRegex('"idempotency_key":"[^"]+"', "g"), '"idempotency_key":""');
    const written = rows();
    writeFileSync(ledger, before);
    rmSync(ledger + ".gates.json", { force: true });
    const expected = runPy(args, repo, env);
    assert.equal(expected.exitCode, 3, expected.stdout + expected.stderr);
    assert.equal(answer.exitCode, expected.exitCode, answer.stdout);
    assert.deepEqual(actions(answer.stdout), actions(expected.stdout));
    assert.ok(expected.stdout.includes(`--ref '${ref}'`), expected.stdout);
    if (deferReason !== undefined) {
      const [scopeCommand = "", reviewCommand = ""] = expected.stdout.split(
        "record with orch.py review-round",
      );
      assert.ok(scopeCommand.includes("orch.py scope"), expected.stdout);
      assert.ok(scopeCommand.includes(`--ref '${ref}'`), expected.stdout);
      assert.ok(reviewCommand.includes(`--ref '${ref}'`), expected.stdout);
      assert.ok(reviewCommand.includes("--merge-from"), expected.stdout);
    }
    const friction = written.split("\n").find((line) => line.startsWith('{"event":"friction",'));
    assert.ok(friction?.includes(`"ref":"${ref}"`) === true, written);
    assert.equal(stable(written), stable(rows()));
    writeFileSync(ledger, before);
    rmSync(ledger + ".gates.json", { force: true });
  }
});
