import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { skillFile } from "../skill-dir.ts";
import { parseDispatchArgs } from "./dispatch-argv.ts";
import { runDispatchCheck } from "./entry.ts";

const oracle = skillFile("scripts/orch.py");
const python = `
import argparse, contextlib, io, json, sys
sys.path.insert(0, sys.argv[1])
import orch_cli, orch_core

parser = orch_cli.build_parser(orch_core, prog="orch.py")
parser._invocation = sys.argv[2]
actions = parser._command_parsers["dispatch-check"]._actions
def result(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            ns = vars(parser.parse_args(["dispatch-check", *argv]))
        except SystemExit as exc:
            return [exc.code, out.getvalue(), err.getvalue()]
        except orch_cli._EmptyPathOption as exc:
            rc = orch_core._empty_path_error(exc)
            return [rc, out.getvalue(), err.getvalue()]
    return [{a.option_strings[-1]: ns[a.dest] for a in actions
             if a.dest in ns and ns[a.dest] is not None and ns[a.dest] is not False},
            bool(err.getvalue())]

cases = json.load(sys.stdin)
for action in actions:
    base = ["--ref", "sample", "--expected", "invalid"]
    for option in action.option_strings:
        value = (list(action.choices)[0] if action.choices else "value")
        if action.dest == "selection":
            base = base[:-2]
        other = (list(action.choices)[-1] if action.choices else "last")
        for n in range(2, len(option) + 1):
            prefix = option[:n]
            split = [prefix] if action.nargs == 0 else [prefix, value]
            inline = [prefix + "=" + value]
            cases.extend([base + split, split + base, base + inline, inline + base,
                          base + split + split, base + split + [prefix + "=" + other],
                          base + inline + [prefix, other]])
        if action.nargs != 0:
            cases.extend([base + [option], base + [option, "-2.5"], base + [option + "=-x"],
                          base + [option, "-"], base + [option, "--err"], base + [option, ""]])
json.dump([[argv, result(argv)] for argv in cases], sys.stdout)
`;

void test("dispatch option spelling, ordering, values and errors match the Python parser", () => {
  const home = mkdtempSync(join(tmpdir(), "ao-dispatch-argv-"));
  try {
    const env = { HOME: home, PATH: process.env.PATH, LANG: "C.UTF-8", AO_ALLOW_PYTHON: "0" };
    const base = ["--ref", "sample", "--expected", "invalid"];
    const cases = [
      [],
      ["--exp", ""],
      ["--ref", ""],
      ["--expected", "x", "--selection", "y"],
      ["--ref", "https://[bad]/o/r/pull/1", "--help"],
      ["--ref", "https://host＠example/o/r/pull/1", "--help"],
      ["--re", "https://user:example@github.com/o/r/pull/1?token=test", "--help"],
      ...[
        ["--"],
        ["--", "--help"],
        ["--", "x", "--", "--help"],
        ["-hspam", "--role", "wrong"],
        ["-hello=x"],
        ["-=x"],
        ["--run-id", "r"],
        ["--work-run", "r"],
        ["--full", "--ful=true"],
        ["--unknown", "abc", "--hlep"],
        ["--observed", "x", "y"],
        ["--role", "reviewr"],
        ["--risk", "medum"],
        ["--complexity", "standrad"],
        ["--risk", "😀"],
        ["--ledger", "\u001c\u00a0"],
        ["--observed=\u3000"],
        ["--repo-dir", "\t", "--help"],
        ["--ref", "https://user:example@github.com/o/r/pull/1?token=test"],
        ["--expected", "--repo", "--role", "xyz"],
        ["--ref", "- space"],
      ].map((extra) => [...base, ...extra]),
    ];
    const py = spawnSync("python3", ["-I", "-c", python, dirname(oracle), oracle], {
      cwd: home,
      env,
      input: JSON.stringify(cases),
      encoding: "utf8",
      maxBuffer: 4 * 1024 ** 2,
    });
    assert.equal(py.status, 0, py.stderr);
    for (const [argv, expected] of JSON.parse(py.stdout) as [
      string[],
      [number, string, string] | [Record<string, string | true>, boolean],
    ][]) {
      const actual = parseDispatchArgs(argv, env);
      const message = JSON.stringify(argv);
      if (typeof expected[0] === "number") {
        assert.ok("result" in actual, message);
        const { result } = actual;
        assert.ok(result.status === "handled", message);
        assert.deepEqual([result.exitCode, result.stdout, result.stderr], expected, message);
      } else {
        assert.ok("args" in actual, message);
        assert.deepEqual(
          [Object.fromEntries(actual.args.flags), actual.advisory],
          expected,
          message,
        );
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

void test("the dispatch entry consumes abbreviated and repeated assets and expected options", () => {
  const home = mkdtempSync(join(tmpdir(), "ao-dispatch-argv-"));
  try {
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      _AO_HANDED_OFF: "1",
      AGENT_ORCHESTRATION_ASSETS: join(home, "existing-assets.yaml"),
    };
    writeFileSync(env.AGENT_ORCHESTRATION_ASSETS, "version: 1\n");
    const argv = [
      "--reF",
      "bad",
      "--ref",
      "sample",
      "--exp",
      "p:m@low",
      "--expec=invalid",
      "--asse",
      "old.yaml",
      "--assets=new.yaml",
    ];
    for (const tokens of [argv, argv.slice(2)]) {
      const py = spawnSync("python3", ["-I", oracle, "dispatch-check", ...tokens], {
        cwd: home,
        env,
        encoding: "utf8",
      });
      assert.ok(py.status === 1 || py.status === 2, py.stderr);
      assert.deepEqual(
        runDispatchCheck(tokens, {
          cwd: home,
          repoRoot: home,
          assetsPath: env.AGENT_ORCHESTRATION_ASSETS,
          env,
        }),
        { status: "handled", exitCode: py.status, stdout: py.stdout, stderr: py.stderr },
      );
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
