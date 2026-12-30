import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import test from "node:test";

import { skillFile } from "../../skill-dir.ts";
import { syntax } from "./argv-specs.ts";
import { parseArgparse } from "./argv.ts";
import { guarded, handled } from "./result.ts";
import { usageBeforeConfig } from "./usage-order.ts";

// Exercise the real parser without executing any command, even when the generated argv is valid.
const oracle = `
import contextlib, io, json, os, sys
sys.path.insert(0, os.path.dirname(sys.argv[1]))
sys.argv[0] = sys.argv[1]
import orch, orch_cli
out = []
for argv in json.load(sys.stdin):
    stdout, stderr = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
        try:
            orch_cli.build_parser(orch, lazy=True).parse_args(argv)
            out.append(None)
        except SystemExit as e:
            out.append([e.code, stdout.getvalue(), stderr.getvalue()])
json.dump(out, sys.stdout)
`;

function corpus() {
  const cases = [
    ["log", "--eve=selec", "--ref", "https://a:b@github.com/o/r/issues/7?x"],
    ["failure", "bad 'message'", "--ref=https://a:b@example.org/path", "--role", "review"],
    ["retro-check", "--repo", "r", "--landing-lane", "directt"],
    ["report", "--event", "- with spaces", "--kind=updat"],
    ["plan", "close", "p", "--outcome", "don"],
    ["pause", "--plan", "p", "--item", "x", "--ref", "y"],
    ["log", "--event", "selec", "--help"],
    ["log", "--event", "selec", "-h"],
    ["item", "p", "a", "--role", "review", "--ref", "https://a:b@example.org/x"],
    ["decide", "p", "--full", "a", "x"],
    ["launch", "--paths", "- text", "--brief-role", "review"],
  ];
  let seed = 150;
  const pick = (list: readonly string[]) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return list[seed % list.length] ?? "";
  };
  for (const command of [...Object.keys(syntax), "log", "failure", "retro-check"]) {
    const tokens = [
      "--",
      "x",
      "y",
      "z",
      "--bad",
      "--r",
      "--he=x",
      "-h=x",
      "--n",
      "--full",
      "--full=1",
      "--role",
      "review",
      "--ref",
      "- x",
      "-2",
      "--re",
      "--role=bad",
      "--helpz",
      "--",
      "--nope a",
      ...(syntax[command]?.options ?? ["--event", "--severity", "--role"]).filter(
        (f) => !["--help", "-h", "--fields", "--limit", "--repo", "--repo-dir"].includes(f),
      ),
    ];
    for (let i = 0; i < 40; i++)
      cases.push([command, ...Array.from({ length: (i % 7) + 1 }, () => pick(tokens))]);
  }
  return cases;
}

await test("seeded command syntax matches orch.py without executing valid inputs", () => {
  const cases = corpus();
  const script = skillFile("scripts/orch.py");
  const result = spawnSync("python3", ["-I", "-B", "-c", oracle, script], {
    encoding: "utf8",
    input: JSON.stringify(cases),
    env: { ...process.env, _AO_HANDED_OFF: "1" },
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  const expected = JSON.parse(result.stdout) as ([number, string, string] | null)[];
  const diffs: unknown[] = [];
  for (const [i, args] of cases.entries()) {
    const [command = "", ...argv] = args;
    const spec = syntax[command];
    const actual =
      spec === undefined
        ? usageBeforeConfig(command, argv, {}, dirname(script), "")
        : guarded(() => {
            parseArgparse(spec, argv);
            return handled(0, []);
          });
    const got =
      actual?.status === "handled" && actual.exitCode !== 0
        ? [actual.exitCode, actual.stdout, actual.stderr]
        : null;
    if (JSON.stringify(got) !== JSON.stringify(expected[i]))
      diffs.push({ args, got, want: expected[i] });
  }
  assert.deepEqual(diffs, []);
});
