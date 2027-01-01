import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { runReviewRoundCommand } from "../review/review-round-cli.ts";
import { parseLandCheck, parseReviewRound, parseScope } from "./namespace.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const cli = join(root, "engine/src/cli.ts");
const cwd = mkdtempSync(join(tmpdir(), "ao-namespace-cli-"));
after(() => rmSync(cwd, { recursive: true, force: true }));

const env = {
  PATH: process.env.PATH,
  HOME: cwd,
  LC_ALL: "C.UTF-8",
  NO_COLOR: "1",
  PYTHONDONTWRITEBYTECODE: "1",
  AO_NATIVE: "0",
  AO_NO_DAEMON: "1",
};

function run(file: string, script: string, argv: string[], engine: string) {
  const { status, stdout, stderr, error } = spawnSync(file, [script, ...argv], {
    cwd,
    env: { ...env, AO_ENGINE: engine },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(error);
  return { status, stdout, stderr };
}

void test("help abbreviations and attached short help arguments match orch.py", () => {
  for (const [flag, code] of [
    ["--hel", 0],
    ["-hx", 0],
    ["-h=x", 2],
  ] as const) {
    for (const command of ["scope", "review-round", "land-check"]) {
      const argv = [command, flag];
      const expected = run("python3", orch, argv, "python");
      assert.equal(expected.status, code, expected.stderr);
      assert.deepEqual(run(process.execPath, cli, argv, "ts"), expected, argv.join(" "));
    }
  }
});

void test("flag diagnostics and runnable examples match orch.py", () => {
  const invocation = `python3 ${shellQuote(orch)}`;
  const cases = [
    {
      argv: ["land-check", "--bogus"],
      line: `see ${invocation} land-check --help for supported flags`,
    },
    {
      argv: ["review-round", "--ref", "PR-1", "--result", "findngs"],
      line: `corrected example: ${invocation} review-round --ref PR-1 --result findings`,
    },
    {
      argv: ["scope", "--base", "a", "--halp"],
      line: "unknown flag '--halp'; did you mean '--help'?",
    },
    {
      argv: ["scope", "--stop", "-- tests green", "--", "--ignored"],
      line: "unrecognized arguments: -- tests green",
    },
  ];
  for (const { argv, line } of cases) {
    const expected = run("python3", orch, argv, "python");
    assert.equal(expected.status, 2, expected.stderr);
    assert.ok(expected.stderr.split("\n").includes(line), expected.stderr);
    assert.deepEqual(run(process.execPath, cli, argv, "ts"), expected, argv.join(" "));
  }
});

void test("ref credentials are stripped before orch.py prints a diagnostic or correction", () => {
  const secret = "fixture-secret";
  const ref = `https://u:${secret}@github.com/o/r/pull/1`;
  const review = ["--result", "findngs", `--ref=${ref}`];
  const scope = ["scope", "--ref", ref, "--base"];
  const land = ["land-check", `--ref=${ref}`, "--risk", "bogus"];
  assert.equal(parseReviewRound(["review-round", ...review], { cwd }).status, "defer");
  assert.equal(parseScope(scope, { cwd }).status, "defer");
  assert.equal(parseLandCheck(land, { cwd }).status, "defer");
  for (const argv of [["review-round", ...review], scope, land]) {
    const expected = run("python3", orch, argv, "python");
    assert.equal(expected.status, 2);
    assert.ok(expected.stderr.includes("advisory: removed URL credentials"));
    assert.ok(!expected.stderr.includes(secret));
    if (argv[0] === "review-round") {
      assert.deepEqual(runReviewRoundCommand(review, { cwd, env }), {
        status: "handled",
        exitCode: expected.status,
        stdout: expected.stdout,
        stderr: expected.stderr,
      });
      assert.ok(
        expected.stderr
          .split("\n")
          .some(
            (line) =>
              line.startsWith("corrected example: ") &&
              line.includes("--ref=https://github.com/o/r/pull/1"),
          ),
      );
    }
    assert.deepEqual(run(process.execPath, cli, argv, "ts"), expected);
  }
});
