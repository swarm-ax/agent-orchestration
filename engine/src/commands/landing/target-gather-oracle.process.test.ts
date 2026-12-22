// The Python oracle for the X2 fact reader: `orch_gate_target.gather` with `core._git`, `git remote`,
// `ls-remote`, the tip policy and its diagnostics, `--forge-state` and the forge remotes faked the same way
// on both sides. A `real` cell runs Git itself in `root` on both sides, and its `ls-remote` fails.
// Cells use the Python field names; `target-gather.process.test.ts` runs the corpus.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import type { YamlMap } from "../../core/yaml.ts";
import { Defer, expandUser } from "../review/report-text.ts";
import { gatherTarget, LandingTimeout } from "./entry.ts";
import type { GatherInput, Json, JsonObject, TargetPorts, TipPolicy } from "./entry.ts";
import { root } from "./policy-oracle.process.test.ts";
import { toYaml } from "./preflight-oracle.process.test.ts";
import { cellFile, pyError } from "./read-json-fake.test.ts";
import { fakeGit } from "./target-check-oracle.process.test.ts";
import type { GitAnswers } from "./target-check-oracle.process.test.ts";
import { cellOf } from "./target-project-oracle.process.test.ts";

const reference = String.raw`
import argparse, builtins, contextlib, json, subprocess, sys, threading, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
gt = orch._sibling_module("orch_gate_target")
version = orch._sibling_module("orch_policy_version")

@contextlib.contextmanager
def patched(target, **fakes):
    saved = {name: getattr(target, name) for name in fakes}
    for name, fake in fakes.items():
        setattr(target, name, fake)
    try:
        yield
    finally:
        for name, value in saved.items():
            setattr(target, name, value)

def answer_key(args):
    if args[0] == "rev-parse":
        return "rev-parse " + args[-1]
    return " ".join(args)

def expand(path):
    if path == "~" or path.startswith("~/"):
        return "/home/oracle" + path[1:]
    slash = path.find("/")
    return "/home/" + path[1:slash] + path[slash:] if path.startswith("~") and slash > 1 else path

def file_value(raw):
    """A cell file: {"$json": text} or {"$bytes": hex} is read as open(encoding="utf-8") and json.load do."""
    if isinstance(raw, dict) and isinstance(raw.get("$json"), str):
        return json.loads(raw["$json"])
    if isinstance(raw, dict) and isinstance(raw.get("$bytes"), str):
        return json.loads(bytes.fromhex(raw["$bytes"]).decode("utf-8"))
    return raw

def fail(spec):
    raise getattr(builtins, spec["raise"])(spec["message"])

def gather_op(c):
    calls = []
    def git(root, *argv, timeout=None):
        args = list(argv[1:] if argv[:1] == ("--no-replace-objects",) else argv)
        calls.append(["git", *args])
        answer = c["git"].get(answer_key(args), [128, "fatal: bad object\n"])
        return answer[0], answer[1]
    def run(argv, **kwargs):
        if argv[1] == "remote":
            calls.append(["git", "remote"])
            answer = c["git"].get("remote", [128, "fatal\n"])
            if answer == "<undecodable>":
                return types.SimpleNamespace(returncode=0, stdout=b"\xff\n")
            if answer[0] == 127:
                raise OSError(answer[1])
            return types.SimpleNamespace(returncode=answer[0], stdout=answer[1].encode())
        calls.append(["ls-remote", argv[4]])
        out = c["ls_remote"].get(argv[4])
        if out is None:
            raise subprocess.CalledProcessError(2, argv)
        return types.SimpleNamespace(returncode=0, stdout=out)
    def load(root, **kwargs):
        tip = kwargs["base_tip"]
        calls.append(["policy", tip])
        spec = c["policy"].get(tip, "<value-error>")
        if spec == "<value-error>":
            raise ValueError("fetch the exact live base commit and its tree from the trusted remote")
        if "raise" in spec:
            fail(spec)
        loaded = {key: value for key, value in spec.items() if key not in ("warnings", "skill_hold")}
        return {**loaded, "invalid_fields": set(spec["invalid_fields"]), "_diagnostics": spec}
    def diagnostics(core_, root, loaded):
        return tuple(loaded["_diagnostics"]["warnings"]), loaded["_diagnostics"]["skill_hold"]
    def read_json(path):
        calls.append(["read", path])
        spec = c["forge_state"]
        if spec == "<invalid>":
            raise ValueError("Expecting value")
        if isinstance(spec, dict) and "raise" in spec:
            fail(spec)
        return file_value(spec)
    def forge_remotes(root, repo, names=None):
        calls.append(["forge", repo, names])
        if isinstance(c["forge_remotes"], dict):
            fail(c["forge_remotes"])
        return iter(c["forge_remotes"])
    fake = types.SimpleNamespace(run=run, DEVNULL=subprocess.DEVNULL, SubprocessError=subprocess.SubprocessError)
    a = argparse.Namespace(**c["a"])
    real = c.get("real", False)
    with patched(orch, **({} if real else {"_git": git}), _load_repo_policy=load, _read_json=read_json,
                 _checkout_forge_remotes=forge_remotes), patched(gt, **({} if real else {"subprocess": fake})), \
            patched(version, diagnostics=diagnostics), patched(gt.os.path, expanduser=expand):
        target = gt.gather(core, a, c["root"], c["assets"], state=c["state"])
    shown = {**target._asdict(), "effective": json.loads(target.effective),
             "cap_policy": json.loads(target.cap_policy), "warnings": list(target.warnings)}
    return [shown, getattr(a, "_snapshot_tip", None), calls]

def run(op):
    try:
        return ["ok", gather_op(op[1])]
    except Exception as exc:
        return ["crash", type(exc).__name__]

def main():
    print(json.dumps([run(op) for op in json.load(sys.stdin)]))

# Python 3.14 sizes RecursionError by the C stack, which RLIMIT_STACK sets for the main thread:
# a thread with a fixed stack makes the depth where json.loads stops the same on every host.
# Python 3.12 and 3.13 stop at a fixed C recursion limit instead, whatever the stack.
threading.stack_size(int(sys.argv[1]))
thread = threading.Thread(target=main)
thread.start()
thread.join()
`;

/** The environment real Git runs in on both sides: no system config, no prompt. */
export const REAL_ENV = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};
/** Linux's default `ulimit -s`, the stack the oracle's Python runs on unless a test names another. */
const STACK = 8 << 20;

export function python(ops: readonly unknown[], stack = STACK): unknown[] {
  const result = spawnSync("python3", ["-c", reference, String(stack)], {
    cwd: root,
    encoding: "utf8",
    env: { ...REAL_ENV, AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

/** Whether the oracle's Python sizes `RecursionError` by the C stack (3.14 and later). */
export function stackSized(): boolean {
  const check = "import sys; print(sys.version_info >= (3, 14))";
  const result = spawnSync("python3", ["-c", check], { encoding: "utf8", env: REAL_ENV });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() === "True";
}

/** A Python exception a port raises: its builtin type name and message. */
export type Raise = { raise: string; message: string };
/** `_load_repo_policy` at a tip with its `diagnostics`, in the Python field names. */
export type PolicyCell = {
  errors: readonly string[];
  invalid_fields: readonly string[];
  source_rel?: string;
  fields: Record<string, string>;
  parsed: JsonObject;
  warnings: readonly string[];
  skill_hold: string | null;
};
export type GatherCell = {
  a: Record<string, Json>;
  root: string;
  assets: JsonObject;
  state: JsonObject | null;
  /** Answers keyed as the target-check oracle keys them; `remote` is `git remote`. */
  git: GitAnswers;
  ls_remote: Record<string, string>;
  policy: Record<string, PolicyCell | Raise | "<value-error>">;
  forge_state: Json;
  forge_remotes: readonly string[] | Raise;
  /** Git runs in `root` itself on both sides, unrecorded, and `ls-remote` fails: see `local`. */
  real?: boolean;
};
export type Op = readonly ["gather", GatherCell];

const isRaise = (spec: Json): spec is Raise =>
  typeof spec === "object" && spec !== null && !Array.isArray(spec) && "raise" in spec;

function raised(spec: Raise): Error {
  if (spec.raise === "TimeoutError") return new LandingTimeout(spec.message);
  if (spec.raise === "TypeError") return new TypeError(spec.message);
  return pyError(spec.raise, spec.message);
}

function tipPolicy(c: GatherCell, tip: string): TipPolicy | null {
  const spec = c.policy[tip] ?? "<value-error>";
  if (spec === "<value-error>") return null;
  if ("raise" in spec) throw raised(spec);
  const { invalid_fields, source_rel, skill_hold, ...rest } = spec;
  return {
    ...rest,
    invalidFields: invalid_fields,
    sourceRel: source_rel ?? null,
    skillHold: skill_hold,
  };
}

/** The fake ports, recording each call as the Python fakes do. */
function ports(c: GatherCell, calls: unknown[]): TargetPorts {
  return {
    lsRemote: (remote) => {
      if (c.real === true) return null;
      calls.push(["ls-remote", remote]);
      return c.ls_remote[remote] ?? null;
    },
    tipPolicy: (tip) => {
      calls.push(["policy", tip]);
      return tipPolicy(c, tip);
    },
    readState: (path) => {
      const expanded = expandUser(path, "/home/oracle");
      calls.push(["read", expanded]);
      const spec = c.forge_state;
      if (spec === "<invalid>") throw new SyntaxError("Expecting value");
      if (isRaise(spec)) throw raised(spec);
      return cellFile(spec);
    },
    forgeRemotes: (repo, names) => {
      calls.push(["forge", repo, names.join("\n")]);
      if ("raise" in c.forge_remotes) throw raised(c.forge_remotes);
      return c.forge_remotes;
    },
  };
}

/** Runs the TypeScript fact reader on a cell: `[target, snapshot tip, calls]`. */
export function gatherOutcome(c: GatherCell, real?: GatherInput["git"]): unknown[] {
  const calls: unknown[] = [];
  let snapshot: string | null = null;
  const target = gatherTarget({
    a: c.a,
    root: c.root,
    git: real ?? fakeGit(c.git, calls),
    ports: ports(c, calls),
    assets: toYaml(c.assets) as YamlMap,
    state: c.state,
    snapshotTip: (tip) => {
      snapshot = tip;
    },
  });
  return [cellOf(target), snapshot, calls];
}

/** The TypeScript answer for one op, `["defer"]` when the port declines to decide; a `real` cell's Git. */
export function local(op: Op, real?: GatherInput["git"]): unknown {
  try {
    return ["ok", gatherOutcome(op[1], real)];
  } catch (error) {
    if (error instanceof Defer) return ["defer"];
    throw error;
  }
}
