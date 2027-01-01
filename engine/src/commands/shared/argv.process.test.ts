import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { parseArgsWith, parseFlagsWith, type ArgsSpec, type Rules } from "./argv.ts";
import { deferralReason, guarded, handled } from "./result.ts";

const rules: Rules = { token: () => {}, value: (value) => value !== "" };
const SPEC: ArgsSpec = {
  command: "demo",
  valued: { "--one": null, "--many": ["a", "b"] },
  switches: ["--on"],
  required: ["first"],
  lastWins: ["--one", "--on"],
  repeat: ["--many"],
  positionals: ["first", "second"],
};

const ORACLE = `
import argparse, contextlib, io, json, sys
p = argparse.ArgumentParser(prog="orch.py demo", allow_abbrev=True)
p.add_argument("--one"); p.add_argument("--many", action="append", choices=["a", "b"])
p.add_argument("--on", action="store_true")
p.add_argument("first"); p.add_argument("second", nargs="?")
out = []
for argv in json.load(sys.stdin):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            a = p.parse_args(argv)
        flags = {"--one": a.one, "--many": a.many and a.many[-1], "--on": a.on or None}
        out.append({"flags": {k: v for k, v in flags.items() if v is not None},
                    "many": a.many or [], "positionals": [v for v in (a.first, a.second) if v is not None]})
    except SystemExit as error:
        out.append(error.code)
json.dump(out, sys.stdout)
`;

const TOKENS = ["a", "b", "x", "--", "--on", "--one", "--many", "--one=b", "--many=a", "-z", ""];

function argvs(length: number): string[][] {
  if (length === 0) return [[]];
  return argvs(length - 1).flatMap((head) => [head, ...TOKENS.map((token) => [...head, token])]);
}

function ours(argv: readonly string[]) {
  let parsed: object | undefined;
  const result = guarded(() => {
    const { flags, repeated, positionals } = parseArgsWith(rules, SPEC, argv);
    const plain = Object.fromEntries(flags);
    parsed = { flags: plain, many: repeated.get("--many") ?? [], positionals };
    return handled(0, []);
  });
  return { result, parsed };
}

await test("every argv the reader decides matches argparse", () => {
  const cases = [...new Map(argvs(4).map((argv) => [JSON.stringify(argv), argv])).values()];
  const python = spawnSync("python3", ["-I", "-c", ORACLE], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(python.status, 0, python.stderr);
  const expected = JSON.parse(python.stdout) as unknown[];
  let accepted = 0;
  for (const [index, argv] of cases.entries()) {
    const { result, parsed } = ours(argv);
    if (result.status === "defer") continue;
    const line = JSON.stringify(argv);
    if (parsed === undefined) assert.equal(expected[index], result.exitCode, line);
    else {
      assert.deepEqual(parsed, expected[index], line);
      accepted++;
    }
  }
  assert.ok(accepted > 100, `only ${accepted} argvs decided`);
});

await test("repeats, the separator and missing positionals", () => {
  const argv = ["--many", "b", "--many=a", "--one=x", "--one", "y", "--", "--on", "-z"];
  assert.deepEqual(ours(argv).parsed, {
    flags: { "--many": "a", "--one": "y" },
    many: ["b", "a"],
    positionals: ["--on", "-z"],
  });
  assert.deepEqual(ours(["--on"]).result, {
    status: "handled",
    exitCode: 2,
    stdout: "",
    stderr:
      "usage: orch.py demo [options]\norch.py demo: error: the following arguments are required: first\n",
  });
});

await test("an optional positional ahead of a required one is never misassigned", () => {
  const spec: ArgsSpec = {
    command: "demo",
    valued: {},
    switches: [],
    required: ["need"],
    positionals: ["maybe", "need"],
  };
  const oracle = `
import argparse, json, sys
p = argparse.ArgumentParser()
p.add_argument("maybe", nargs="?"); p.add_argument("need")
json.dump([[v for v in vars(p.parse_args(a)).values() if v is not None] for a in json.load(sys.stdin)], sys.stdout)
`;
  const cases = [["x"], ["x", "y"]];
  const python = spawnSync("python3", ["-I", "-c", oracle], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(python.status, 0, python.stderr);
  const expected = JSON.parse(python.stdout) as string[][];
  for (const [index, argv] of cases.entries()) {
    let values: readonly string[] | undefined;
    const result = guarded(() => {
      values = parseArgsWith(rules, spec, argv).positionals;
      return handled(0, []);
    });
    if (argv.length < 2) assert.equal(result.status, "defer");
    else assert.deepEqual(values, expected[index]);
  }
});

await test("a spec that declares nothing new still defers repeats and the separator", () => {
  const spec = { command: "demo", valued: { "--one": null }, switches: [], required: [] };
  for (const [argv, reason] of [
    [["--one=a", "--one=b"], "repeated flag"],
    [["--", "a"], "flag needs argparse"],
    [["a"], "flag needs argparse"],
  ] as const)
    assert.throws(
      () => parseFlagsWith(rules, spec, argv),
      (error) => deferralReason(error) === reason,
    );
});
