// Seeded operations for the landing finish differential: a base check of
// base-ops-harness.process.test.ts gives the scripted world, the base tips, the head and the policy
// blobs; on them each op builds a land-check namespace (write, receipt or one-call; GitHub, an
// executable or a forge state), the preflight's range and coordinates, a policy, evidence, action
// and attestation, a saved receipt that is the decision or one field off, and a script for every
// fake Python's real `_finish_landing` calls. FINISH_CALLS is that Python.
import { isCommitSha } from "../../review/refs.ts";
import { fingerprint } from "../args.ts";
import type { JsonObject } from "../ports.ts";
import { baseOp, SHA } from "./base-ops-harness.process.test.ts";
import type { BaseOp } from "./base-ops-harness.process.test.ts";
import { T0, world } from "./base-world-harness.process.test.ts";
import { canonicalLinkedIssues, policyBlobOidLocal, pyJsonLoads } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

/** A fake's answer: a value, or an error by its Python class and message. */
/** A fake's answer; `mutate` makes the port's direct queue call its before-mutate hook first, where
 * GitHub's enqueue would (Python's direct call passes none). */
export type Step = {
  readonly return?: unknown;
  readonly raise?: readonly [string, unknown];
  readonly mutate?: true;
};
export type Fake =
  | "read"
  | "merge"
  | "queue"
  | "closing"
  | "recheck"
  | "effect"
  | "write"
  | "lock"
  | "github"
  | "executable";

export type FinishOp = Omit<BaseOp, "kind" | "check" | "require"> & {
  readonly kind: "finish";
  readonly target: string;
  readonly argv: readonly string[];
  readonly set: Readonly<Record<string, unknown>>;
  readonly current: Readonly<Record<string, unknown>>;
  readonly coordinates: readonly (readonly [string, unknown])[];
  readonly saved: Readonly<Record<string, unknown>> | null;
  readonly repo: string | null;
  readonly inputs: JsonObject;
  readonly evidence: JsonObject;
  readonly action: string;
  readonly attestation: JsonObject | null;
  readonly script: Readonly<Partial<Record<Fake, readonly Step[]>>>;
};

const ISSUES = [
  ["github.com/o/r#2", "github.com/o/r#1"],
  [],
  ["github.com/o/r#1", "github.com/o/r#1", "", 7],
];
const sha = (value: unknown, fallback: string): string =>
  typeof value === "string" && value.length === 40 && isCommitSha(value) ? value : fallback;
const step = (gen: Gen, odds: number, errors: readonly Step[], usual: Step = {}): Step[] => [
  gen.next() < odds ? gen.pick(errors) : usual,
];

/** `fields` without the ones left undefined. */
const some = (fields: Readonly<Record<string, unknown>>): JsonObject =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as JsonObject;

/** One of `odd` at `odds`, else one of `usual`. */
const rare = (gen: Gen, odds: number, usual: readonly unknown[], odd: readonly unknown[]) =>
  gen.pick(gen.next() < odds ? odd : usual);

/** The namespace: the mode, the forge source, the ledger and the namespace fields P10 set. */
function namespace(gen: Gen, target: string, adapter: string | null) {
  const roll = gen.next();
  const mode = roll < 0.37 ? "write" : roll < 0.99 ? "receipt" : "once";
  const argv = ["land-check", `--ref=${target}`, "--risk=high", `--target=${target}`];
  argv.push(adapter === null ? "--forge-state=state.json" : `--adapter=${adapter}`);
  if (mode === "write") argv.push(`--write-receipt=${gen.pick(["w.json", "~/w.json", "/r/w"])}`);
  if (mode === "receipt")
    argv.push("--receipt=r.json", `--operation=${gen.pick(["merge", "merge", "queue"])}`);
  if (mode === "once") argv.push("--operation=merge");
  if (gen.next() < 0.06) argv.push("--queue-confirmation=pending");
  const ledger = gen.pick([
    "led/ledger.jsonl",
    "/var/led/ledger.jsonl",
    "ledger.jsonl",
    "",
    "assets",
  ]);
  if (ledger === "assets") argv.push("--assets=/cfg/assets.yaml");
  else if (ledger !== "") argv.push(`--ledger=${ledger}`);
  return { mode, argv };
}

/** The range the preflight read, at `base`. */
function range(gen: Gen, target: string, base: string, head: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    repo: target.slice(0, target.indexOf("#")),
    target,
    base,
    base_ref: "main",
    head,
    merge_queue: gen.next() < 0.8,
    draft: false,
    linked_issues: gen.pick(ISSUES),
  };
  if (gen.next() < 0.1) delete fields["linked_issues"];
  return fields;
}

/** The live range: the preflight's, its base moved or one field drifted, with its policy blob. */
function reread(gen: Gen, current: Record<string, unknown>, moved: unknown, blob: unknown): Step {
  if (gen.next() < 0.04)
    return gen.pick<Step>([
      { raise: ["ValueError", "forge read failed"] },
      { raise: ["OSError", "io"] },
    ]);
  const live: Record<string, unknown> = {
    ...current,
    base: gen.next() < 0.6 ? current["base"] : moved,
  };
  if (blob !== null) live["policy_blob_oid"] = blob;
  const roll = gen.next();
  if (roll < 0.06) live[gen.pick(["head", "draft", "base_ref"])] = gen.pick([SHA.X, true, "dev"]);
  else if (roll < 0.2) live["linked_issues"] = gen.pick(ISSUES);
  return { return: live };
}

/** The decision Python would make, as a saved receipt, with one field off at times. */
function receipt(gen: Gen, decision: Record<string, unknown>, oldTip: string) {
  const saved: Record<string, unknown> = {
    ...decision,
    base_tip: gen.next() < 0.85 ? decision["base_tip"] : oldTip,
  };
  if (gen.next() < 0.25) saved["decision"] = "queued";
  if (gen.next() < 0.12) {
    const key = gen.pick([
      "risk",
      "policy",
      "evidence",
      "linked_issues",
      "queue",
      "policy_blob_oid",
      "base",
    ]);
    if (gen.next() < 0.3) delete saved[key];
    else saved[key] = gen.pick<unknown>(["other", [], true, null]);
  }
  return saved;
}

const FAILURES: readonly Step[] = [
  { raise: ["Pending", [SHA.H, ["ci", "lint"]]] },
  { raise: ["ValueError", "merge refused"] },
  { raise: ["LandingRetry", "GitHub is busy"] },
  { raise: ["OSError", "io"] },
];

function script(gen: Gen, live: Step): FinishOp["script"] {
  const stop = () => ({ return: gen.next() < 0.06 });
  return {
    read: [live],
    merge: step(gen, 0.15, FAILURES),
    queue: step(gen, 0.15, FAILURES),
    closing: step(gen, 0.05, [{ raise: ["ValueError", "check GitHub access"] }], {
      return: gen.pick(ISSUES),
    }),
    recheck: [stop(), stop()],
    effect: step(gen, 0.06, [
      { raise: ["ValueError", "identity changed"] },
      { raise: ["TypeError", "boom"] },
    ]),
    write: step(gen, 0.08, [{ raise: ["OSError", "EACCES"] }]),
    lock: step(gen, 0.05, [{ raise: ["Unusable", "landing lock x is unusable (busy); fix it"] }]),
    github: step(gen, 0.12, FAILURES, { return: gen.pick(["queued", "merged", ""]) }),
    executable: step(
      gen,
      0.12,
      FAILURES,
      gen.pick([{}, { return: "merged; run the status command above" }]),
    ),
  };
}

function finishOp(gen: Gen): FinishOp {
  let base = baseOp(gen);
  while (base.kind !== "invariant") base = baseOp(gen);
  const { check: c = {}, require: _require, kind: _kind, ...common } = base;
  const target = gen.pick(["github.com/o/r#12", "github.com/o/r#12", "gitlab.com/g/p#3"]);
  const adapter = base.adapter;
  const { mode, argv } = namespace(gen, target, adapter);
  const [oldTip, newTip] = [sha(c["oldTip"], SHA.O), sha(c["newTip"], SHA.N)];
  // The base moved since the receipt, or the live read will move it.
  const tip = gen.next() < 0.2 ? newTip : oldTip;
  const current = range(gen, target, tip, sha(c["head"], SHA.H));
  const reviewed =
    typeof c["reviewedBase"] === "string" && c["reviewedBase"] !== ""
      ? c["reviewedBase"].toLowerCase()
      : SHA.R;
  const set = {
    base: reviewed,
    head: current["head"],
    ...(gen.next() < 0.8 ? { _landing_retry_command: "orch.py land-check --retry" } : {}),
    // `--repo` names a checkout argparse checks on disk, so the op sets it as P10 found it.
    ...(gen.next() < 0.08 ? { repo: "/src/repo" } : {}),
  };
  const coordinates: [string, unknown][] = [
    ["repo", current["repo"]],
    ["target", target],
    ["base_tip", tip],
    ["base_ref", "main"],
    ["head", current["head"]],
    ["ref", target],
    ["risk", "high"],
  ];
  const inputs = some({
    land: rare(gen, 0.04, ["make land", "make land", ""], [undefined, 7]),
    enqueue: gen.pick([true, true, false, undefined, "yes"]),
    merge_queue_checks: rare(gen, 0.03, [undefined, undefined, "in-queue", "auto", ""], [7]),
    merged_result_check: gen.pick([null, null, null, "make check", ""]),
  });
  const evidence = some({
    selected: { reviews: [] },
    waived_verification: gen.pick([undefined, undefined, { reason: "docs" }, "", null]),
  });
  const repo = gen.pick(["github.com/o/r", "github.com/o/r", null]);
  // The decision `_finish_landing` makes, on a fresh copy of the world.
  const model = world(common.world);
  const git = {
    exec: model.exec,
    env: { PATH: "/usr/bin" },
    clock: model.clock,
    gitDeadline: common.gitDeadline === null ? null : T0 + common.gitDeadline,
  };
  const blob = policyBlobOidLocal(git, "repo", tip);
  const waived = evidence["waived_verification"];
  const decision: Record<string, unknown> = {
    version: 1,
    decision: "land",
    ...Object.fromEntries(coordinates),
    base: reviewed,
    ledger_repo: repo,
    linked_issues: canonicalLinkedIssues(
      pyJsonLoads(JSON.stringify(current["linked_issues"] ?? null)),
    ),
    policy: fingerprint(inputs),
    evidence: fingerprint(evidence),
    ...(blob === null || blob === "" ? {} : { policy_blob_oid: blob }),
    ...(waived === undefined || waived === "" || waived === null
      ? {}
      : { waived_verification: waived }),
    ...(inputs["enqueue"] === true ? { queue: true } : {}),
  };
  const live = reread(
    gen,
    current,
    gen.pick([newTip, newTip, c["newTip"]]),
    gen.pick([null, blob, c["live"] ?? null]),
  );
  return {
    ...common,
    kind: "finish",
    target,
    deadline: null,
    timeout: null,
    argv,
    set,
    current,
    coordinates,
    saved: mode === "receipt" ? receipt(gen, decision, oldTip) : null,
    repo,
    inputs,
    evidence,
    action: gen.pick(["land now", "land now; then announce", "land later"]),
    attestation: gen.pick<JsonObject | null>([
      null,
      null,
      { signal: "trusted-adapter" },
      { signal: "status:review/cross-family/abc" },
      {},
      { other: 1 },
      null,
    ]),
    script: script(gen, live),
  };
}

/** `count` operations from `seed`. */
export function finishOperations(seed: number, count: number): FinishOp[] {
  const gen = generator(seed);
  return Array.from({ length: count }, () => finishOp(gen));
}

/** The Python call for base-world-harness's oracle: the real `_finish_landing` and
 * `execute_queue_or_merge` with their real receipt, range, policy blob and command helpers, the
 * other collaborators faked as the op scripts them. It returns the namespace, the outcome, the
 * gate's events, whether it dropped its inputs, every fake call and the printed lines. */
export const FINISH_CALLS = String.raw`
import hashlib
parser = orch._sibling_module("orch_cli").build_parser(core)
pre = orch._sibling_module("orch_landing_preflight")
landing = orch._sibling_module("orch_landing")
queue_receipt = orch._sibling_module("orch_landing_queue_receipt")
KINDS = (landing.QueueOutcomeUnknown, landing.LandingRetry, OSError, KeyError, TypeError,
         AttributeError, ValueError)
FIN = {}

def kind(exc):
    return next((cls.__name__ for cls in KINDS if isinstance(exc, cls)), type(exc).__name__)

def step(name):
    steps = FIN["script"].get(name)
    entry = steps.pop(0) if steps else {}
    if "raise" in entry:
        cls, message = entry["raise"]
        if cls == "Pending":
            raise landing.PendingRequiredChecks(*message)
        raise {"ValueError": ValueError, "OSError": OSError, "LandingRetry": landing.LandingRetry,
               "Unusable": base.LandingLockUnusable, "TypeError": TypeError,
               "QueueOutcomeUnknown": landing.QueueOutcomeUnknown}[cls](message)
    return entry.get("return")

def record(*row):
    FIN["calls"].append(list(row))

def head_of(value):
    return value.get("head") if isinstance(value, dict) else None

def forge(core_, a, operation, current=None, **kw):
    record("forge", operation, head_of(current), kw.get("attestation"))
    return step(operation)

def closing(target, *, expected_head=None, expected_base_ref=None, deadline=None):
    record("closing", target, expected_head, expected_base_ref)
    got = step("closing")
    return [] if got is None else got

def recheck(core_, a, ledger_path, **kw):
    record("recheck", ledger_path)
    return FIN["gate"].hold("review", "hold landing; ledger moved") if step("recheck") else None

def effect(core_, *, live=None):
    record("effect", head_of(live))
    step("effect")

def atomic(path, text, **kw):
    record("write", path, text)
    step("write")

@contextlib.contextmanager
def lock(core_, path, deadline=None):
    record("lock", path)
    step("lock")
    yield

def lock_path(ledger, target):
    name = "land." + hashlib.sha256(str(target).encode("utf-8")).hexdigest() + ".lock.sqlite"
    return base.lock_file_path(os.path.dirname("/real/" + ledger), name)

def options(kw):
    return [kw.get(key) for key in ("regime", "merged_result_check", "reviewed_base", "repo_dir",
                                     "expected_policy_blob")]

def github(core_, a, current, live, decision, attestation, land, **kw):
    record("github", head_of(current), current is live, json.dumps(decision, sort_keys=True),
           attestation, land, *options(kw))
    print("queued by github")
    kw["before_mutate"]()
    return step("github")

def executable(core_, a, current, live, saved, decision, attestation, **kw):
    record("executable", head_of(current), json.dumps(saved, sort_keys=True),
           json.dumps(decision, sort_keys=True), attestation, *options(kw))
    print("queued by the adapter")
    kw["before_mutate"]()
    got = step("executable")
    return "queued; run the status command above" if got is None else got

def advice(core_, a, head):
    record("advice", head)
    return "; advice for " + head

class Gate:
    def __init__(self):
        self.inputs, self.events = "digest", []

    def hold(self, reason, action=None, *, record=True, **kw):
        self.events.append(["hold", reason, action, record])
        return 3

    def passed(self, **kw):
        self.events.append(["passed"])

pre._landing_forge_call = forge
landing.github_closing_issues = closing
base.recheck_ledger_before_execution = recheck
base.bounded_file_lock = lock
base.target_lock_path = lock_path
orch._sibling_module("orch_identity_admission").validate_effect = effect
orch._sibling_module("orch_gate_target").check_receipt_target = lambda *a, **kw: None
orch._sibling_module("orch_identity_shadow_router").observe_landing_execution = lambda *a, **kw: None
orch._sibling_module("orch_worktrees").landing_advice = advice
orch._sibling_module("orch_landing_once")._execute_one_call = lambda *a, **kw: "one-call"
queue_receipt.queue_with_github = github
queue_receipt.queue_with_executable = executable
core._atomic_text = atomic
core._default_repo_dir = lambda directory: "repo" if directory == "." else directory
core._action = lambda text: FIN["gate"].events.append(["action", text])
os.environ["HOME"] = "/home/u"
os.environ.pop("AGENT_ORCHESTRATION_ASSETS", None)
PLAIN = (str, bool, int, float, list, dict)

def finish_call(op, item):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            ns = parser.parse_args(op["argv"])
    except (SystemExit, Exception):
        return ["argv-error"]
    for key, value in op["set"].items():
        setattr(ns, key, value)
    entry = {k: v for k, v in vars(ns).items() if v is None or isinstance(v, PLAIN)}
    FIN.update(calls=[], script={k: list(v) for k, v in op["script"].items()}, gate=Gate())
    prepared = (item, dict(op["current"]), dict(op["coordinates"]), op["saved"])
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            result = ["rc", pre._finish_landing(core, ns, prepared, op["repo"], op["inputs"],
                                                op["evidence"], op["action"], op["attestation"], FIN["gate"])]
    except Exception as exc:
        result = ["raise", kind(exc), str(exc)]
    gate = FIN["gate"]
    return [entry, result, gate.events, gate.inputs is None, FIN["calls"], out.getvalue().splitlines()]

EXTRA.update(finish=finish_call)
`;
