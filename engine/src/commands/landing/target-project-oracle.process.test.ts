// The Python oracle for the pure decisions of `orch_gate_target` (X2): `remote_choice`, `project_target`,
// `project_head`, `project_remote`, `_follow` and `admit`, with `core._git` faked for `admit`'s one read.
// Cells use the Python field names; `target-project.process.test.ts` runs the corpus.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { Defer } from "../review/report-text.ts";
import {
  admitTarget,
  follow,
  LandingError,
  projectHead,
  projectRemote,
  projectTarget,
  remoteChoice,
} from "./entry.ts";
import type { Json, JsonObject, Target, TargetFacts, UnresolvedHead } from "./entry.ts";
import { root } from "./policy-oracle.process.test.ts";
import { fakeGit } from "./target-check-oracle.process.test.ts";
import type { GitAnswers } from "./target-check-oracle.process.test.ts";

const reference = String.raw`
import argparse, contextlib, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
gt = orch._sibling_module("orch_gate_target")

class Gate:
    def __init__(self):
        self.last_reason, self.records = None, []
    def hold(self, reason, action=None, *, followups=(), record=True, detail=None):
        self.last_reason = reason
        if record:
            self.records.append(reason)
        if action is not None:
            core._action(action)
        return 3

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

def facts(f):
    return gt.Facts(**{**f, "policy": json.dumps(f["policy"]),
                       "compatibility_warnings": tuple(f["compatibility_warnings"])})

def target(t):
    return gt.Target(**{**t, "effective": json.dumps(t["effective"]), "cap_policy": json.dumps(t["cap_policy"]),
                        "warnings": tuple(t["warnings"])})

def shown(t):
    if isinstance(t, str):
        return t
    return {**t._asdict(), "effective": json.loads(t.effective), "cap_policy": json.loads(t.cap_policy),
            "warnings": list(t.warnings)}

def remote_op(c):
    unresolved = tuple(c["unresolved"]) if c["unresolved"] else None
    return shown(gt.project_remote(c["names"], c["preferred"], c["matches"],
                                   {name: facts(f) for name, f in c["facts"].items()},
                                   c["head"], c["root"], c["repo"], unresolved))

def admit_op(c):
    calls, out, gate = [], io.StringIO(), Gate()
    def git(root, *argv, timeout=None):
        calls.append(["git", *argv])
        answer = c["git"].get(" ".join(argv), [128, "fatal\n"])
        return answer[0], answer[1]
    a, replay = argparse.Namespace(**c["a"]), argparse.Namespace(**c["replay"])
    with patched(orch, _git=git), contextlib.redirect_stdout(out):
        try:
            rc = gt.admit(core, a, target(c["target"]), gate, replay, c["repo_dir"])
        except ValueError as exc:
            return ["raise", str(exc), out.getvalue().splitlines(), calls]
    return ["admit", rc, gate.last_reason, gate.records, out.getvalue().splitlines(), calls]

OPS = {
    "choice": lambda names, preferred, matches: list(gt.remote_choice(names, preferred, matches)),
    "project": lambda f, head, root: shown(gt.project_target(facts(f), head, root)),
    "head": lambda remote, root, value, shape: shown(gt.project_head(remote, root, value, shape)),
    "remote": remote_op,
    "follow": lambda anchor, chosen, other: shown(gt._follow(target(anchor), target(chosen), other)),
    "admit": admit_op,
}

def run(op):
    try:
        return ["ok", OPS[op[0]](*op[1:])]
    except Exception as exc:
        return ["crash", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

export function python(ops: readonly unknown[]): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

/** `orch_gate_target.Facts` with its Python field names; `policy` is the parsed effective policy. */
export type FactsCell = {
  remote: string;
  branch: string | null;
  named: boolean;
  tip: string | null;
  base: string | null;
  contains_base: boolean;
  contains_head: boolean;
  base_on_head: boolean;
  policy: JsonObject;
  error: string;
  local: string | null;
  authority: string | null;
  compatibility_warnings: readonly string[];
  skill_hold: string | null;
  refetch: string;
};
/** `orch_gate_target.Target` with its Python field names; `effective` and `cap_policy` are parsed. */
export type TargetCell = {
  remote: string | null;
  head: string | null;
  base: string | null;
  branch: string | null;
  tip: string | null;
  fresh: boolean;
  effective: JsonObject;
  error: string;
  warnings: readonly string[];
  reason: string;
  fix: string;
  setup: string;
  kind: string;
  moved: boolean;
  adapter: boolean;
  resolve: string;
  ask: string;
  cap_policy: JsonObject;
  skill_hold: string | null;
  range_error: string;
  timed_out: boolean;
};
export type RemoteCell = {
  names: readonly string[];
  preferred: string | null;
  matches: readonly string[];
  facts: Record<string, FactsCell>;
  head: string | null;
  root: string;
  repo: string | null;
  unresolved: UnresolvedHead | null;
};
export type AdmitCell = {
  a: Record<string, Json>;
  replay: Record<string, Json>;
  target: TargetCell;
  repo_dir: string;
  git: GitAnswers;
};
export type Op =
  | readonly ["choice", readonly string[], string | null, readonly string[]]
  | readonly ["project", FactsCell, string | null, string]
  | readonly ["head", string, string, string, string]
  | readonly ["remote", RemoteCell]
  | readonly ["follow", TargetCell, TargetCell, string]
  | readonly ["admit", AdmitCell];

export const factsOf = (f: FactsCell): TargetFacts => ({
  remote: f.remote,
  branch: f.branch,
  named: f.named,
  tip: f.tip,
  base: f.base,
  containsBase: f.contains_base,
  containsHead: f.contains_head,
  baseOnHead: f.base_on_head,
  policy: f.policy,
  error: f.error,
  local: f.local,
  authority: f.authority,
  compatibilityWarnings: f.compatibility_warnings,
  skillHold: f.skill_hold,
  refetch: f.refetch,
});
export const targetOf = (t: TargetCell): Target => ({
  ...t,
  policy: t.effective,
  capPolicy: t.cap_policy,
  skillHold: t.skill_hold,
  rangeError: t.range_error,
  timedOut: t.timed_out,
});
/** A TypeScript `Target` in the oracle's field names. */
export const cellOf = (t: Target | string): TargetCell | string =>
  typeof t === "string"
    ? t
    : {
        remote: t.remote,
        head: t.head,
        base: t.base,
        branch: t.branch,
        tip: t.tip,
        fresh: t.fresh,
        effective: t.policy,
        error: t.error,
        warnings: t.warnings,
        reason: t.reason,
        fix: t.fix,
        setup: t.setup,
        kind: t.kind,
        moved: t.moved,
        adapter: t.adapter,
        resolve: t.resolve,
        ask: t.ask,
        cap_policy: t.capPolicy,
        skill_hold: t.skillHold,
        range_error: t.rangeError,
        timed_out: t.timedOut,
      };

function remoteOutcome(c: RemoteCell): TargetCell | string {
  const facts = new Map(Object.entries(c.facts).map(([name, f]) => [name, factsOf(f)]));
  return cellOf(projectRemote({ ...c, facts }));
}

function admitOutcome(c: AdmitCell): unknown[] {
  const calls: unknown[] = [];
  const lines: string[] = [];
  const emit = (line: string) => lines.push(line);
  const git = fakeGit(c.git, calls);
  try {
    const input = {
      a: c.a,
      replay: c.replay,
      target: targetOf(c.target),
      repoDir: c.repo_dir,
      git,
      emit,
    };
    const stop = admitTarget(input);
    if (stop === undefined) return ["admit", null, null, [], lines, calls];
    if (stop.action !== null) lines.push(`action: ${stop.action}`);
    const records = stop.recorded === null ? [] : [stop.recorded];
    return ["admit", stop.rc, stop.lastReason, records, lines, calls];
  } catch (error) {
    if (error instanceof LandingError) return ["raise", error.message, lines, calls];
    throw error;
  }
}

function outcome(op: Op): unknown {
  switch (op[0]) {
    case "choice":
      return remoteChoice(op[1], op[2], op[3]);
    case "project":
      return cellOf(projectTarget(factsOf(op[1]), op[2], op[3]));
    case "head":
      return cellOf(projectHead(op[1], op[2], op[3], op[4]));
    case "remote":
      return remoteOutcome(op[1]);
    case "follow":
      return cellOf(follow(targetOf(op[1]), targetOf(op[2]), op[3]));
    case "admit":
      return admitOutcome(op[1]);
  }
}

/** The TypeScript answer for one op, `["defer"]` when the port declines to decide. */
export function local(op: Op): unknown {
  try {
    return ["ok", outcome(op)];
  } catch (error) {
    if (error instanceof Defer) return ["defer"];
    throw error;
  }
}
