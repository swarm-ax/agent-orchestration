// The Python oracle for the High risk paths and the stale-target check: `_landing_high_risk`,
// `_check_landing_target` and `review_advisory`'s inline plan, with `core._git`, the merged-result runner
// and the clock faked the same way on both sides. `target-check.process.test.ts` runs it over the corpus.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import type { GitResult } from "../../core/git-exec.ts";
import type { YamlMap } from "../../core/yaml.ts";
import type { Git } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { checkLandingTarget, landingHighRisk, LandingError, planReminder } from "./entry.ts";
import type { FinalRange, Json, JsonObject, Reminder } from "./entry.ts";
import { root } from "./policy-oracle.process.test.ts";
import { toYaml } from "./preflight-oracle.process.test.ts";

const reference = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
landing_policy = orch._sibling_module("orch_landing_policy")
landing_check = orch._sibling_module("orch_landing_check")
review_plan = orch._sibling_module("orch_review_plan")
CLOCK = types.SimpleNamespace(monotonic=lambda: 1000.0)

class Gate:
    def __init__(self):
        self.last_reason, self.records, self.pending = None, [], []
    def hold(self, reason, action=None, *, followups=(), record=True, detail=None):
        self.last_reason = reason
        if record:
            self.records.append(reason)
        if action is not None:
            core._action(action)
        return 3
    def defer_reminder(self, producer, prefix="advisory: "):
        self.pending.append((producer, prefix))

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
    if args[0] == "diff":
        return "diff"
    if args[0] == "rev-parse":
        return "rev-parse " + args[-1]
    return " ".join(args)

def fake_git(answers, calls):
    def git(root, *argv, timeout=None):
        args = list(argv[1:] if argv[:1] == ("--no-replace-objects",) else argv)
        calls.append(["git", *args])
        answer = answers.get(answer_key(args), [128, "fatal: bad object\n"])
        if answer == "<undecodable>":
            raise UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte")
        return answer[0], answer[1]
    return git

def shape(lines):
    return list(lines) if isinstance(lines, tuple) else lines

def reminders(gate):
    return [[prefix, shape(producer(None))] for producer, prefix in gate.pending]

def risk_op(c):
    calls = []
    with patched(orch, _git=fake_git(c["git"], calls)):
        try:
            return ["risk", landing_policy._landing_high_risk(core, argparse.Namespace(**c["a"]), "/repo", c["policy"]), calls]
        except ValueError as exc:
            return ["error", str(exc), calls]

def target_op(c):
    calls, out, gate = [], io.StringIO(), Gate()
    a, replay = argparse.Namespace(**c["a"]), argparse.Namespace(**c["replay"])
    pre = types.SimpleNamespace(gate=gate, target_tip=c["tip"], repo_dir=c["root"], replay=replay,
                                local_remote=c["local_remote"])
    policy = types.SimpleNamespace(queue=c["queue"], target_policy=c["policy"], repo="o/r", ref=c["ref"],
                                   assets=c["assets"])
    def merged(root, tip, head, command, extra_env=(), *, deadline=None):
        if not command:
            return False
        calls.append(["merged", root, tip, head, command, list(extra_env), deadline])
        for line in c["merged"]["print"]:
            print(line)
        return c["merged"]["result"]
    with patched(orch, _git=fake_git(c["git"], calls)), patched(core._landing_preflight, _merged_result_check=merged), \
            patched(landing_check, time=CLOCK), contextlib.redirect_stdout(out):
        rc = landing_check._check_landing_target(core, a, pre, policy, c["head"], c["cap_recovery"], c["cap_final"])
        produced = reminders(gate)
    return [rc, gate.last_reason, gate.records, out.getvalue().splitlines(), produced, calls]

def plan_op(a, steps, replan):
    gate = Gate()
    advice = types.SimpleNamespace(steps=tuple(steps), replan=replan)
    review_plan.review_advisory(core, gate, argparse.Namespace(**a), ValueError(advice))
    return reminders(gate)

OPS = {"risk": risk_op, "target": target_op, "plan": plan_op}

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

/** `[rc, output]` from `core._git`, or `<undecodable>` for a UnicodeDecodeError. */
export type GitAnswer = readonly [number, string] | "<undecodable>";
export type GitAnswers = Readonly<Record<string, GitAnswer>>;
export type RiskCell = { a: Record<string, Json>; policy: JsonObject; git: GitAnswers };
export type TargetCell = {
  a: Record<string, Json>;
  replay: Record<string, Json>;
  root: string;
  tip: string;
  head: string;
  local_remote: string | null;
  queue: boolean;
  policy: JsonObject;
  ref: string;
  assets: JsonObject;
  cap_recovery: string | null;
  cap_final: FinalRange | null;
  git: GitAnswers;
  merged: { result: boolean; print: readonly string[] };
};
export type Op =
  | readonly ["risk", RiskCell]
  | readonly ["target", TargetCell]
  | readonly ["plan", Record<string, Json>, readonly string[], boolean];

const encoder = new TextEncoder();
const answerKey = (args: readonly string[]) => {
  if (args[0] === "diff") return "diff";
  if (args[0] === "rev-parse") return `rev-parse ${args.at(-1) ?? ""}`;
  return args.join(" ");
};

/** The fake `core._git`: what the cell answers for each read, `[128, fatal]` otherwise. */
export function fakeGit(answers: GitAnswers, calls: unknown[]): Git {
  return (args): GitResult => {
    calls.push(["git", ...args]);
    const answer = answers[answerKey(args)] ?? [128, "fatal: bad object\n"];
    if (answer === "<undecodable>")
      return {
        code: 0,
        stdoutBytes: Uint8Array.of(0xff),
        stdout: "\ufffd",
        stderr: "",
        text: "\ufffd",
      };
    const [code, text] = answer;
    return { code, stdoutBytes: encoder.encode(text), stdout: text, stderr: "", text };
  };
}

const produced = (reminders: readonly Reminder[]) =>
  reminders.map((reminder) => [reminder.prefix, reminder.produce()]);

function riskOutcome(c: RiskCell): unknown {
  const calls: unknown[] = [];
  try {
    return ["risk", landingHighRisk(c.a, fakeGit(c.git, calls), c.policy), calls];
  } catch (error) {
    if (error instanceof LandingError) return ["error", error.message, calls];
    throw error;
  }
}

/** Runs the TypeScript target check on a cell: `[rc, reason, records, lines, reminders, calls]`. */
export function targetOutcome(c: TargetCell): unknown[] {
  const calls: unknown[] = [];
  const lines: string[] = [];
  const reminders: Reminder[] = [];
  const result = checkLandingTarget({
    a: c.a,
    replay: c.replay,
    repoDir: c.root,
    tip: c.tip,
    localRemote: c.local_remote,
    head: c.head,
    queue: c.queue,
    targetPolicy: c.policy,
    ref: c.ref,
    assets: toYaml(c.assets) as YamlMap,
    capRecovery: c.cap_recovery,
    capFinal: c.cap_final,
    git: fakeGit(c.git, calls),
    clock: () => 1000,
    mergedResult: {
      run: ({ root: dir, tip, head, command, env, deadline }) => {
        calls.push(["merged", dir, tip, head, command, env, deadline]);
        lines.push(...c.merged.print);
        return c.merged.result;
      },
    },
    defer: (reminder) => reminders.push(reminder),
  });
  if (result !== undefined && result.action !== null) lines.push(`action: ${result.action}`);
  const records = result === undefined || result.recorded === null ? [] : [result.recorded];
  return [
    result?.rc ?? null,
    result?.lastReason ?? null,
    records,
    lines,
    produced(reminders),
    calls,
  ];
}

/** The TypeScript answer for one op, `["defer"]` when the port declines to decide. */
export function local(op: Op): unknown {
  try {
    if (op[0] === "risk") return ["ok", riskOutcome(op[1])];
    if (op[0] === "target") return ["ok", targetOutcome(op[1])];
    return ["ok", produced([planReminder(op[1], op[2], op[3])])];
  } catch (error) {
    if (error instanceof Defer) return ["defer"];
    throw error;
  }
}
