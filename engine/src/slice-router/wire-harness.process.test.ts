import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { testCliEntry } from "../../tooling/test-cli-entry.ts";
import { skillFile } from "../skill-dir.ts";

const cli = testCliEntry();
function run(home: string, python: boolean, args: string[], env: Record<string, string> = {}) {
  const command: [string, string] = python
    ? ["python3", skillFile("scripts/orch.py")]
    : [process.execPath, cli];
  const result = spawnSync(command[0], [command[1], ...args], {
    cwd: home,
    encoding: "utf8",
    timeout: 30000,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      AO_ENGINE: "ts",
      ...(python ? { _AO_HANDED_OFF: "1" } : {}),
      ...env,
    },
  });
  assert.ifError(result.error);
  return [result.status, result.stdout, result.stderr];
}

for (const prefix of [[], ["--harness", "demo"]]) {
  await test("keyed log rejects a changed harness after " + (prefix[1] ?? "no prefix"), (t) => {
    const args = "log --event friction --ref r --repo r --note n --idempotency-key k1".split(" ");
    const exercise = (python: boolean) => {
      const home = mkdtempSync(join(tmpdir(), "wire-key-"));
      execFileSync("git", ["init", "-q", home]);
      t.after(() => rmSync(home, { recursive: true, force: true }));
      assert.equal(run(home, python, [...prefix, ...args])[0], 0);
      return run(home, python, ["--harness", "other", ...args]);
    };
    const oracle = exercise(true);
    assert.equal(oracle[0], 1);
    assert.deepEqual(exercise(false), oracle);
  });
}

await test("land-check retry repeats the explicit harness", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wire-retry-"));
  execFileSync("git", ["init", "-q", home]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const args = [
    "--harness",
    "demo",
    "land-check",
    "--ref",
    "o/r#1",
    "--risk",
    "low",
    "--base",
    "a".repeat(40),
    "--head",
    "b".repeat(40),
  ];
  const oracle = run(home, true, args);
  assert.ok(String(oracle[1]).includes("--harness demo land-check"));
  assert.deepEqual(run(home, false, args), oracle);
});

await test("prefixed followups retries keep the explicit harness", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wire-followups-"));
  execFileSync("git", ["init", "-q", home]);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const kind of ["ui-review", "resume"]) {
    const add = ["followups", "--add", "--kind", kind, "--ref", "r1", "--needs", "pool:engine"];
    assert.equal(run(home, true, add)[0], 0);
  }
  for (const edit of [["--done"], ["--rekey", "--ref", "r2"]]) {
    const [flag = "", ...rest] = edit;
    const args = ["--harness", "demo", "followups", flag, "r1", ...rest];
    const oracle = run(home, true, args);
    assert.ok(String(oracle[1]).includes("orch.py --harness demo followups " + flag));
    assert.deepEqual(run(home, false, args), oracle);
  }
});

await test("a prefixed command outside the verified list is left to Python", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wire-unlisted-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const command of [["followups"], ["board", "--nudge"], ["exhaust", "pool", "limit"]]) {
    const args = ["--harness", "demo", ...command];
    const [status, stdout, stderr] = run(home, false, args, { AO_ALLOW_PYTHON: "0" });
    assert.deepEqual([status, stdout], [1, ""], command.join(" "));
    assert.ok(String(stderr).includes("--harness"), String(stderr));
  }
});

await test("scope retry repeats the harness words as typed", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wire-scope-"));
  const state = mkdtempSync(join(tmpdir(), "wire-scope-ledger-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], {
      cwd: home,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/acme/demo.git");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "head");
  const ledger = join(state, "ledger.jsonl");
  const args = [
    "--harness=demo",
    "scope",
    "--base",
    base,
    "--head",
    git("rev-parse", "HEAD"),
    "--ref",
    "#12",
    "--author",
    "claude:claude-opus-5-5@high",
    "--author-role",
    "implementer",
    "--ledger",
    ledger,
    "--full",
  ];
  const oracle = run(home, true, args);
  assert.ok(String(oracle[1]).includes("retry: orch.py --harness=demo scope"), String(oracle[1]));
  rmSync(ledger);
  assert.deepEqual(run(home, false, args, { AO_ALLOW_PYTHON: "0" }), oracle);
});

/** A temporary home with a two-commit checkout, removed after the test. */
function checkout(t: TestContext, policy = "") {
  const home = mkdtempSync(join(tmpdir(), "wire-repo-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...args], {
      cwd: home,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  writeFileSync(join(home, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n" + policy);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "head");
  return { home, base, head: git("rev-parse", "HEAD") };
}

await test("prefixed retro-check answers natively and repeats the harness", (t) => {
  const policy = '- Retro lanes: {"default": "direct"}\n- Retro land: required-checks\n';
  const { home, base, head } = checkout(t, policy);
  const args = ["--harness", "demo", "retro-check", "--repo", "demo", "--landing-lane", "direct"];
  args.push("--base", base, "--head", head);
  const oracle = run(home, true, args);
  assert.ok(String(oracle[1]).includes("orch.py --harness demo land-check"), String(oracle[1]));
  assert.deepEqual(run(home, false, args, { AO_ALLOW_PYTHON: "0" }), oracle);
  const own = { AO_ALLOW_PYTHON: "0", AGENT_ORCHESTRATION_HARNESS: "demo" };
  assert.equal(run(home, false, args, own)[0], 1);
});

await test("prefixed snapshot answers natively", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wire-snapshot-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const listing = '{"threads": [{"threadId": "worker", "status": "idle"}]}';
  writeFileSync(join(home, "threads.json"), listing);
  const args = "--harness demo snapshot --from t3 threads.json --out out.json".split(" ");
  const exercise = (python: boolean) => {
    const result = run(home, python, args, { AO_ALLOW_PYTHON: "0" });
    return [...result, readFileSync(join(home, "out.json"), "utf8")];
  };
  const oracle = exercise(true);
  assert.equal(oracle[0], 0);
  assert.deepEqual(exercise(false), oracle);
});

// The engine builds these examples itself, so Python is disallowed.
for (const line of [
  "land-check --ref x --risk hgh",
  "scope --base main --role implementor",
  "review-round --ref x --result claen",
  "dispatch-check --ref r --expected codex:gpt-5.4@high --role reviwer",
  "select --available codex:gpt-5.4 --role reviwer",
  "snapshot x --from code",
]) {
  const [command = "", ...rest] = line.split(" ");
  await test(`a prefixed ${command} corrected example keeps the harness words`, (t) => {
    const { home } = checkout(t);
    const args = ["--harness=demo", command, ...rest];
    const oracle = run(home, true, args);
    assert.ok(String(oracle[2]).includes("orch.py --harness=demo " + command), String(oracle[2]));
    assert.deepEqual(run(home, false, args, { AO_ALLOW_PYTHON: "0" }), oracle);
  });
}

// The engine leaves these usage errors to Python.
for (const line of [
  "classify --size 9",
  "policy --review-required yesx",
  "retro-check --repo demo --landing-lane direc",
]) {
  const [command = "", ...rest] = line.split(" ");
  await test(`a prefixed ${command} choice error reads as Python's`, (t) => {
    const { home } = checkout(t);
    const args = ["--harness=demo", command, ...rest];
    const oracle = run(home, true, args);
    assert.ok(String(oracle[2]).includes("invalid choice"), String(oracle[2]));
    assert.deepEqual(run(home, false, args), oracle);
  });
}
