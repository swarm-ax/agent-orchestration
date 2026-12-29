import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { testCliEntry } from "../../../tooling/test-cli-entry.ts";
import { makeBox, makeRepo, NOW, runPython } from "./cra5a-fixtures.process.test.ts";

function fixture(limit: number) {
  const { cwd, git } = makeRepo();
  git("remote", "remove", "origin");
  function commit(file: string, text: string) {
    writeFileSync(join(cwd, file), text);
    git("add", file);
    git("commit", "-m", file);
    return git("rev-parse", "HEAD");
  }
  const base = commit(
    "AGENTS.md",
    `## Orchestration\n- Repo-name: widget\n- Review-options: {"max_rounds":${limit},"hygiene_paths":["notes.md"]}\n`,
  );
  const first = commit("a.txt", "first\n");
  const notes = commit("notes.md", "notes\n");
  const next = commit("a.txt", "next\n");
  const last = commit("notes.md", "last\n");
  return { cwd, base, first, notes, next, last };
}
function ledger(path: string) {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const { idempotency_key: _key, ...row } = JSON.parse(line) as Record<string, unknown>;
      return row;
    });
}

for (const [name, limit] of [
  ["blocking", 2],
  ["delta", 3],
  ["first", 3],
  ["after cap", 2],
  ["third", 3],
  ["patch", 3],
  ["review", 3],
] as const) {
  void test("unresolved PR counts hygiene rounds: " + name, () => {
    const { cwd, base, first, notes, next, last } = fixture(limit);
    const repeat = name === "patch" || name === "review";
    const hygieneFirst = name === "first" || repeat;
    const {
      env,
      assets,
      pyLedger: path,
    } = makeBox(repeat ? `preferences:\n  review:\n    round_counting: ${name}\n` : "");
    const args = (run: string, head: string, delta?: string, blocking = false) => [
      "--repo-dir",
      cwd,
      "--repo-name",
      "widget",
      "--assets",
      assets,
      "--ledger",
      path,
      "--now",
      NOW,
      "--ref",
      "PR-1",
      "--base",
      hygieneFirst ? first : base,
      "--head",
      head,
      "--run-id",
      run,
      "--evidence",
      run,
      "--reviewer",
      "codex:gpt-6.3-astra@medium",
      "--implementer",
      "claude:claude-opus-5-6@medium",
      ...(delta !== undefined ? ["--delta-from", delta] : []),
      ...(blocking
        ? ["--result", "findings", "--finding-class", "security=1"]
        : ["--result", "clean"]),
    ];
    const seed = (argv: string[]) => {
      const py = runPython(cwd, argv, env);
      assert.equal(py.rc, 0, py.stdout);
    };
    if (hygieneFirst) seed(args("r1", notes));
    else seed(args("r1", first));
    let argv = args("r2", notes, first, name === "blocking");
    if (name === "first") argv = args("r2", next);
    if (repeat) {
      seed(args("r2", notes));
      argv = args("r3", next);
    }
    if (name === "third") {
      seed(argv);
      argv = args("r3", next);
    }
    if (name === "after cap") {
      seed(args("r2", next));
      argv = args("r3", last, next);
    }
    const before = readFileSync(path);
    const index = path + ".gates.json";
    const gates = existsSync(index) ? readFileSync(index) : undefined;
    const py = runPython(cwd, argv, env);
    assert.equal(py.rc, 0, py.stdout);
    assert.ok(
      py.stdout.includes(
        "round: " + (argv.includes("r3") && name !== "patch" ? 3 : 2) + "/" + limit,
      ),
      py.stdout,
    );
    const expected = ledger(path);
    if (name === "blocking") {
      assert.ok(py.stdout.includes("review-round --cap"));
      // The native engine also records advisory paths for blocking findings.
      const finding = expected.find((r) => r.run_id === "r2");
      assert.ok(finding);
      finding.paths = ["a.txt", "notes.md"];
      assert.ok(expected.some((r) => r.event === "friction"));
      assert.ok(expected.some((r) => r.reason === "redesign"));
    }
    const native = process.env.AO_TEST_NATIVE_BIN;
    for (const exe of native === undefined ? [process.execPath] : [process.execPath, native]) {
      writeFileSync(path, before);
      if (gates) writeFileSync(index, gates);
      else rmSync(index, { force: true });
      const result = spawnSync(
        exe,
        [...(exe === native ? [] : [testCliEntry()]), "review-round", ...argv],
        { cwd, env: { ...env, AO_ENGINE: "ts", AO_ALLOW_PYTHON: "0" }, encoding: "utf8" },
      );
      assert.equal(result.status, py.rc, result.stderr);
      assert.equal(result.stdout, py.stdout);
      assert.deepEqual(ledger(path), expected);
    }
  });
}
