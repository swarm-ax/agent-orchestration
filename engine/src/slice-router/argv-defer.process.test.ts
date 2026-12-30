import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

import { argvDefer } from "./argv-defer.ts";
import inventory from "./argv-inventory.json" with { type: "json" };
import { runPorted, type Dispatch } from "./wire.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../skills/agent-orchestration/scripts");
const INVENTORY = `
import argparse, json, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_cli
table = {}
for name, p in orch_cli.build_parser(orch)._command_parsers.items():
    flags, req, low, high, slots = [], [], 0, 0, []
    for a in p._actions:
        if isinstance(a, argparse._HelpAction):
            continue
        if not a.option_strings:
            # An index names one positional only while every earlier one takes exactly one token.
            assert not a.choices or (a.nargs is None and None not in slots), (name, a.dest)
            slots.append("|".join(a.choices or ()) if a.nargs is None else None)
            low += a.nargs in (None, "+")
            high = None if high is None or a.nargs in ("+", "*") else high + 1
            continue
        kind = ("!" if a.nargs == 0 else "+" if a.nargs == "+" else "*" if a.nargs == "*"
                else "?" if a.nargs == "?" else "#" if a.type is int else "")
        choices = "=" + "|".join(map(str, a.choices)) if a.choices else ""
        for flag in a.option_strings:
            token = kind + flag[2:] + choices
            if token not in flags:
                flags.append(token)
        if a.required:
            req.append(a.option_strings[0][2:])
    mutex = [f"{x}:{y}" for g in p._mutually_exclusive_groups
             for i, x in enumerate(s for a in g._group_actions for s in a.option_strings)
             for y in [s for a in g._group_actions for s in a.option_strings][i + 1:]]
    table[name] = {"flags": " ".join(sorted(flags)), "req": " ".join(sorted(req)), "mutex": " ".join(mutex),
                   "min": low, "max": high, "alias": bool(p._has_checkout_alias),
                   "choices": " ".join(slot or "" for slot in slots) if any(slots) else ""}
print(json.dumps(table))
`;

await test("argv-inventory.json is build_parser's surface", () => {
  const run = spawnSync("python3", ["-c", INVENTORY, SCRIPTS], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(inventory, JSON.parse(run.stdout));
});

const CASES: [string, "usage" | "unported"][] = [
  ["board --bogus", "usage"],
  ["board --mine", "usage"],
  ["board --mine --full", "usage"],
  ["board --from-nowhere=1", "usage"],
  ["close-nothing --bogus", "unported"],
  ["scope --base main --task nope", "usage"],
  ["scope", "usage"],
  ["classify --size 3", "usage"],
  ["history --models --gates", "usage"],
  ["plan close", "usage"],
  ["board --mine me", "unported"],
  ["board --mi me", "unported"],
  ["board --mine=-x", "unported"],
  ["board --full --full", "unported"],
  ["board -- --bogus", "unported"],
  ["board --bogus --help", "unported"],
  ["history --role unknown", "unported"],
  ["retro-check --repo r --paths", "unported"],
  ["retro-check --repo r --paths a b", "unported"],
  ["land-check --ref 1 --risk low --retry-removed", "unported"],
  ["snapshot a b c", "unported"],
  [`snapshot --from t3${" ./page.json".repeat(100)}`, "unported"],
  [`tick${" ./page.json".repeat(100)}`, "unported"],
  ["plan bogus foo", "usage"],
  ["plan bogus", "usage"],
  ["plan bogus --help", "usage"],
  // Classifier covers build_parser; the router keeps schedule-codex retired (`command not ported`, exit 1).
  ["schedule-codex nope x", "usage"],
  ["operator-turn nope", "usage"],
  ["status nope", "usage"],
  ["status p nope", "usage"],
  ["status p --full nope", "usage"],
  ["status p ok", "unported"],
  // CPython 3.12 reads `-123a` as an option-like token and prints help.
  ["plan -123a --help", "unported"],
  ["status p -123a --help", "unported"],
  ["plan close foo", "unported"],
  ["plan --help bogus", "unported"],
];

await test("argvDefer says usage exactly where argparse rejects the line", () => {
  const python = `
import contextlib, io, json, sys
sys.path.insert(0, sys.argv[1])
import orch, orch_cli
out = []
for line in json.loads(sys.argv[2]):
    with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
        try:
            orch_cli.build_parser(orch).parse_args(line.split())
            out.append(False)
        except SystemExit as stop:
            out.append(stop.code == 2)
print(json.dumps(out))
`;
  const lines = CASES.map(([line]) => line).filter((line) => !line.startsWith("close-"));
  const run = spawnSync("python3", ["-c", python, SCRIPTS, JSON.stringify(lines)], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const rejected = JSON.parse(run.stdout) as boolean[];
  for (const [line, expected] of CASES) {
    const [command = "", ...argv] = line.split(" ");
    assert.equal(argvDefer(command, argv), expected, line);
    // A rejection the classifier misses only costs exit 1; the reverse must never happen.
    if (expected === "usage") assert.equal(rejected[lines.indexOf(line)], true, line);
  }
});

await test("with Python disallowed a deferral exits 2 for usage errors and 1 otherwise", async () => {
  const dispatch: Dispatch = () => ({ status: "defer", reason: "flag needs argparse" });
  const run = async (argv: string[]) => {
    let err = "";
    const code = await runPorted(argv, {
      native: true,
      node: false,
      allowPython: false,
      defaultEngine: "ts",
      env: { HOME: "/nonexistent", PATH: "" },
      cwd: "/",
      read: () => undefined,
      load: () => Promise.resolve(dispatch),
      stdout: () => {},
      stderr: (text) => (err += text),
    });
    return [code, err];
  };
  assert.deepEqual(await run(["board", "--bogus"]), [
    2,
    "error: invalid arguments for orch board\naction: run orch board --help and correct the arguments\n",
  ]);
  assert.deepEqual(await run(["board", "--mine", "me"]), [
    1,
    "error: flag needs argparse\naction: this orch board call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers\n",
  ]);
});

await test("with Python disallowed, open positionals pass and bad positional choices exit 2", async () => {
  const dispatch: Dispatch = () => ({ status: "defer", reason: "needs Python" });
  const run = async (argv: string[]) => {
    let err = "";
    const code = await runPorted(argv, {
      native: true,
      node: false,
      allowPython: false,
      defaultEngine: "ts",
      env: { HOME: "/nonexistent", PATH: "" },
      cwd: "/",
      read: () => undefined,
      load: () => Promise.resolve(dispatch),
      stdout: () => {},
      stderr: (text) => (err += text),
    });
    return [code, err];
  };
  const pages = Array.from({ length: 100 }, () => "./page.json");
  assert.equal((await run(["snapshot", "--from", "t3", ...pages]))[0], 1);
  assert.deepEqual(await run(["plan", "bogus", "foo"]), [
    2,
    "error: invalid arguments for orch plan\naction: run orch plan --help and correct the arguments\n",
  ]);
});
