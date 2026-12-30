// Seeded operations for the one-call execution differential (F15.12-F15.20). A base check of
// base-ops-harness.process.test.ts gives the scripted world, the base tips, the head and the policy
// blobs. On them each op builds:
// - a one-call land-check namespace (GitHub or an executable adapter) with its --wait-checks fields;
// - the preflight's range, a policy, an attestation and the --wait-checks environment;
// - a script for every fake Python's real `_execute_one_call` calls.
// ONCE_CALLS is that Python. A script's last step repeats, so a waiting loop keeps its last answer.
import { isCommitSha } from "../../review/refs.ts";
import type { JsonObject } from "../ports.ts";
import { baseOp, SHA } from "./base-ops-harness.process.test.ts";
import type { BaseOp } from "./base-ops-harness.process.test.ts";
import { T0 } from "./base-world-harness.process.test.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";
import { FRESH_CHECKS, UNICODE_CHECKS } from "./unicode-checks-harness.process.test.ts";

/** A fake's answer: a value or an error by its Python class and message. `confirm` lists the removal
 * ids GitHub's state hands to `on_retry_removed`; a mutation may first check `verify` as the live
 * base and blob, and an `early` one fails before its checks. */
export type Step = {
  readonly return?: unknown;
  readonly raise?: readonly [string, unknown];
  readonly confirm?: readonly unknown[];
  readonly verify?: readonly [unknown, unknown];
  readonly early?: true;
};
export type Fake =
  | "lock"
  | "state"
  | "closing"
  | "read"
  | "status"
  | "admission"
  | "marker"
  | "recheck"
  | "effect"
  | "write"
  | "unlink"
  | "mutate";

export type OnceOp = Omit<BaseOp, "kind" | "check" | "require" | "adapter"> & {
  readonly kind: "once";
  readonly target: string;
  readonly argv: readonly string[];
  readonly set: Readonly<Record<string, unknown>>;
  readonly current: Readonly<Record<string, unknown>>;
  readonly useQueue: boolean;
  readonly attestation: JsonObject | null;
  readonly inputs: JsonObject;
  readonly env: Readonly<Record<string, string>>;
  /** The ledger's real path the admission file sits beside, and the target it is keyed by. */
  readonly ledger: string;
  readonly rawTarget: string | null;
  readonly script: Readonly<Partial<Record<Fake, readonly Step[]>>>;
};

const ISSUES = [
  ["github.com/o/r#2", "github.com/o/r#1"],
  [],
  ["github.com/o/r#1", "github.com/o/r#1", "", 7],
];
const CHECKS: readonly unknown[] = [
  undefined,
  [],
  [],
  [{ name: "ci", status: "pending", required: true }],
  [
    { name: "ci", status: "PENDING", required: true },
    { name: "lint", status: "success", required: true },
  ],
  [{ name: "lint", status: "failed", required: true }],
  [{ name: "ci", status: "pending", required: false }],
  [
    { name: "ci", status: "pending", required: true },
    { name: "lint", status: "error", required: true },
  ],
  "nope",
];
const sha = (value: unknown, fallback: string): string =>
  typeof value === "string" && value.length === 40 && isCommitSha(value) ? value : fallback;
const step = (gen: Gen, odds: number, errors: readonly Step[], usual: Step = {}): Step =>
  gen.next() < odds ? gen.pick(errors) : usual;
const rare = <T>(gen: Gen, odds: number, usual: readonly T[], odd: readonly T[]): T =>
  gen.pick(gen.next() < odds ? odd : usual);
const some = (fields: Readonly<Record<string, unknown>>): JsonObject =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as JsonObject;

/** The range the preflight read, at `base`. */
function range(gen: Gen, target: string, base: string, head: string): Record<string, unknown> {
  return {
    repo: target.slice(0, target.indexOf("#")),
    target,
    base,
    base_ref: "main",
    head,
    merge_queue: gen.next() < 0.8,
    draft: false,
    linked_issues: gen.pick(ISSUES),
  };
}

/** A live read: the preflight's range, its base moved or one field drifted, with its policy blob and
 * required checks. */
function live(gen: Gen, current: Record<string, unknown>, moved: string, blob: unknown): Step {
  if (gen.next() < 0.04) return { raise: ["ValueError", "forge read failed"] };
  const read: Record<string, unknown> = {
    ...current,
    base: gen.next() < 0.6 ? current["base"] : moved,
  };
  if (blob !== null) read["policy_blob_oid"] = blob;
  const roll = gen.next();
  if (roll < 0.05) read[gen.pick(["head", "draft", "base_ref"])] = gen.pick([SHA.X, true, "dev"]);
  else if (roll < 0.1) read["linked_issues"] = gen.pick(ISSUES);
  const checks = gen.pick(gen.next() < 0.04 ? UNICODE_CHECKS : CHECKS);
  if (checks !== undefined) read["checks"] = checks;
  return { return: read };
}

/** GitHub's state of the PR: its head, branch, status and closing references or removal event. */
function githubState(gen: Gen, head: string, issues: unknown): Step {
  if (gen.next() < 0.04) return { raise: ["ValueError", "check GitHub access to PR status"] };
  const status = gen.pick(["open", "open", "open", "open", "open", "queued", "merged", "removed"]);
  const event = { reason: gen.pick(["conflict", ""]), id: gen.pick(["ev-1", "r-2"]) };
  const refs = gen.next() < 0.92 ? issues : gen.pick(ISSUES);
  return {
    return: [
      gen.next() < 0.93 ? head : SHA.X,
      gen.next() < 0.96 ? "main" : "dev",
      status,
      status === "removed" ? event : refs,
    ],
    confirm: gen.pick([[], [], ["ev-1"]]),
  };
}

/** The executable adapter's status of a range. */
function adapterStatus(gen: Gen, head: string): Step {
  const roll = gen.next();
  if (roll < 0.05) return { raise: ["ValueError", "forge adapter status failed: boom"] };
  if (roll < 0.15)
    return {
      return: {
        status: gen.pick(["pending", "merged"]),
        head: gen.next() < 0.85 ? head : SHA.X,
        base_ref: gen.pick(["main", "main", "dev"]),
      },
    };
  if (roll < 0.2)
    return {
      return: { status: "removed", reason: "flaky", removal_id: gen.pick(["r-1", "", "ev-1"]) },
    };
  return { return: { status: "not admitted" } };
}

/** The attempt marker a read finds: mostly none, or an earlier attempt's. */
function marker(gen: Gen, retry: unknown): Step {
  if (gen.next() < 0.85) return { raise: ["FileNotFound", "ENOENT"] };
  return gen.pick<Step>([
    { return: { state: "admitted", retry_removed: retry } },
    { return: { state: "admitted", retry_removed: "r-old" } },
    { return: { state: "pending", retry_removed: retry } },
    { return: { state: "pending", retry_removed: null } },
    { return: { state: "done" } },
    { return: [1] },
    { raise: ["ValueError", "Expecting value"] },
  ]);
}

/** The queue or merge call's answer. */
function mutation(gen: Gen, head: string, moved: string, blob: unknown): Step {
  const verify: Step =
    gen.next() < 0.35
      ? { verify: [gen.pick([moved, moved, SHA.O, SHA.X]), gen.pick([blob, blob, null, "x"])] }
      : {};
  if (gen.next() < 0.62) return verify;
  const failure = gen.pick<readonly [string, unknown]>([
    ["Pending", [head, ["ci"]]],
    ["ValueError", "merge refused"],
    ["LandingRetry", "GitHub is busy"],
    ["QueueOutcomeUnknown", "adapter queue timed out"],
    ["QueueOutcomeUnknown", "queue outcome unknown: adapter exited"],
    ["Unknown", ["required checks unknown", "orch.py land-check --unknown"]],
    ["Unknown", ["required checks unknown", null]],
    ["OSError", "io"],
    ["TypeError", "boom"],
  ]);
  return { ...verify, ...(gen.next() < 0.3 ? { early: true as const } : {}), raise: failure };
}

/** The lock's polls: busy a few times, then held or unusable; under a short deadline it may stay
 * busy until the deadline passes. */
function lock(gen: Gen, stuck: boolean): Step[] {
  const busy = gen.next() < 0.1 ? gen.pick([1, 2, 3]) : 0;
  const polls: Step[] = Array.from({ length: busy }, () => ({ return: "busy" }));
  if (stuck && gen.next() < 0.1) return [...polls, { return: "busy" }];
  return [...polls, { return: gen.next() < 0.03 ? "unusable" : "ok" }];
}

/** The --wait-checks environment; a short budget keeps a waiting loop to a few dozen attempts. */
function environment(gen: Gen): Record<string, string> {
  const env: Record<string, string> = {};
  if (gen.next() < 0.5)
    env["AO_WAIT_CHECKS_BASE_SECONDS"] = gen.pick(["0.25", "0.5", "1", "x", "0", "1e9", " 0.25\t"]);
  if (gen.next() < 0.4)
    env["AO_WAIT_CHECKS_MAX_SECONDS"] = gen.pick(["0.5", "1", "2", "nan", "1_0"]);
  env["AO_WAIT_CHECKS_BUDGET_SECONDS"] = gen.pick(["0.5", "1.25", "3", " 2 ", "6.25", "+.75"]);
  if (gen.next() < 0.004) env["AO_WAIT_CHECKS_BUDGET_SECONDS"] = "\u0663";
  return env;
}

function onceOp(gen: Gen): OnceOp {
  let base = baseOp(gen);
  while (base.kind !== "invariant") base = baseOp(gen);
  const { check: c = {}, require: _require, kind: _kind, adapter: _adapter, ...common } = base;
  const github = gen.next() < 0.55;
  const target = github ? "github.com/o/r#12" : gen.pick(["github.com/o/r#12", "gitlab.com/g/p#3"]);
  const adapter = github ? "github" : "/opt/adapter";
  const [oldTip, newTip] = [sha(c["oldTip"], SHA.O), sha(c["newTip"], SHA.N)];
  const head = sha(c["head"], SHA.H);
  const current = range(gen, target, oldTip, head);
  const blob = gen.pick([null, c["live"] ?? null, c["expected"] ?? null]);
  const argv = ["land-check", `--ref=${target}`, "--risk=high", `--target=${target}`];
  argv.push(`--adapter=${adapter}`, "--operation=merge");
  const ledger = gen.pick([
    "led/ledger.jsonl",
    "/var/led/ledger.jsonl",
    "ledger.jsonl",
    "",
    "assets",
  ]);
  if (ledger === "assets") argv.push("--assets=/cfg/assets.yaml");
  else if (ledger !== "") argv.push(`--ledger=${ledger}`);
  const waitChecks = gen.pick<unknown>([false, false, true, true, "yes"]);
  const given = gen.pick<unknown>([null, null, T0 + 0.5, T0 + 2.25, T0 + 6.25, T0 - 1]);
  const issues = gen.next() < 0.9 ? current["linked_issues"] : gen.pick(ISSUES);
  const retry = gen.pick([null, null, null, "ev-1"]);
  const set: Record<string, unknown> = {
    base: typeof c["reviewedBase"] === "string" ? c["reviewedBase"].toLowerCase() : SHA.R,
    head,
    _linked_issues: issues,
    retry_removed: retry,
    wait_checks: waitChecks,
    _wait_checks_deadline: rare<unknown>(gen, 0.005, [given], ["soon"]),
  };
  if (gen.next() < 0.8) set["_landing_retry_command"] = "orch.py land-check --retry";
  if (gen.next() < 0.2) set["_landing_recovery"] = gen.pick(["orch.py land-check --recover", ""]);
  if (gen.next() < 0.06) set["repo"] = "/src/repo";
  if (github && gen.next() < 0.005) delete set["_linked_issues"];
  if (gen.next() < 0.003) current["head"] = null;
  const useQueue = gen.next() < 0.6;
  const inputs = some({
    enqueue: useQueue ? true : undefined,
    merge_queue_checks: rare<unknown>(
      gen,
      0.008,
      [undefined, undefined, "in-queue", "before-enqueue", "auto", ""],
      [7],
    ),
    merged_result_check: gen.pick([null, null, null, "make check", ""]),
  });
  const stuck = waitChecks === true && typeof given === "number" && given <= T0 + 2.25;
  const reads = () => live(gen, current, newTip, blob);
  const states = () => githubState(gen, head, issues);
  const statuses = () => adapterStatus(gen, head);
  const mutations = () => mutation(gen, head, newTip, blob);
  const stop = (): Step => ({ return: gen.next() < 0.05 });
  return {
    ...common,
    kind: "once",
    target,
    argv,
    set,
    current,
    useQueue,
    attestation: rare<JsonObject | null>(
      gen,
      0.005,
      [
        null,
        null,
        { signal: "trusted-adapter" },
        { signal: "status:review/cross-family/abc" },
        {},
        { other: 1 },
      ],
      [{ signal: 7 }],
    ),
    inputs,
    env: environment(gen),
    ledger: gen.pick(["/led/ledger.jsonl", "/var/x/ledger.jsonl"]),
    rawTarget: gen.pick([target, target, null]),
    script: {
      lock: lock(gen, stuck),
      state: [states(), states(), states()],
      closing: [
        step(gen, 0.05, [{ raise: ["ValueError", "check GitHub access"] }], { return: issues }),
      ],
      read: [reads(), reads(), reads()],
      status: [statuses(), statuses(), statuses()],
      admission: [
        gen.pick<Step>([
          { return: { head, base_ref: "main" } },
          { return: {} },
          { raise: ["OSError", "ENOENT"] },
        ]),
      ],
      marker: [marker(gen, retry), marker(gen, retry)],
      recheck: [stop(), stop(), { return: false }],
      effect: [
        step(gen, 0.05, [
          { raise: ["ValueError", "identity changed"] },
          { raise: ["TypeError", "boom"] },
        ]),
        {},
      ],
      write: [
        step(gen, 0.04, [{ raise: ["OSError", "EACCES"] }]),
        step(gen, 0.04, [{ raise: ["OSError", "EACCES"] }]),
        step(gen, 0.06, [{ raise: ["OSError", "EACCES"] }]),
        {},
      ],
      unlink: [
        gen.pick<Step>([
          {},
          { raise: ["FileNotFound", "ENOENT"] },
          { raise: ["OSError", "EBUSY"] },
        ]),
        {},
      ],
      mutate: [mutations(), mutations(), {}],
    },
  };
}

/** A confirmed retry that clears an older attempt's marker just before the queue's required
 * checks, which are not ASCII; half of them defer after the reads. */
function freshRetry(gen: Gen, op: OnceOp): OnceOp {
  const read = (op.script.read ?? []).map((entry): Step => {
    const value = entry.return;
    if (typeof value !== "object" || value === null) return entry;
    return { return: { ...value, checks: gen.pick(FRESH_CHECKS) } };
  });
  const state = [op.current["head"], "main", "open", op.set["_linked_issues"]];
  return {
    ...op,
    useQueue: true,
    inputs: { ...op.inputs, enqueue: true },
    set: { ...op.set, retry_removed: "ev-1" },
    script: {
      ...op.script,
      read,
      marker: [{ return: { state: "pending", retry_removed: "ev-0" } }],
      state: [{ return: state, confirm: ["ev-1"] }],
      status: [{ return: { status: "removed", reason: "flaky", removal_id: "ev-1" } }],
    },
  };
}

/** `count` operations from `seed`. */
export function onceOperations(seed: number, count: number): OnceOp[] {
  const gen = generator(seed);
  return Array.from({ length: count }, () => {
    const op = onceOp(gen);
    return gen.next() < 0.03 ? freshRetry(gen, op) : op;
  });
}

/** The Python call for base-world-harness's oracle: the real `_execute_one_call` with its real live
 * range, base invariance, policy blob, attempt markers, lock wait, admission and retry commands, the
 * other collaborators faked as the op scripts them. The identity observer is retired from the port
 * and does nothing here. It returns the namespace, the outcome, the gate's events, whether it
 * dropped its inputs, the namespace writes, every fake call and the printed lines. */
export const ONCE_CALLS = String.raw`
parser = orch._sibling_module("orch_cli").build_parser(core)
pre = orch._sibling_module("orch_landing_preflight")
landing = orch._sibling_module("orch_landing")
once = orch._sibling_module("orch_landing_once")
ONCE = {}
KINDS = (OSError, KeyError, TypeError, AttributeError, RuntimeError, ValueError)
WRITES = ("_landing_recovery", "_observed_landing", "_confirmed_retry_removed", "retry_removed",
          "_linked_issues", "target", "adapter")
ERRORS = {"ValueError": ValueError, "OSError": OSError, "TypeError": TypeError,
          "FileNotFound": FileNotFoundError, "LandingRetry": landing.LandingRetry,
          "QueueOutcomeUnknown": landing.QueueOutcomeUnknown}
SCRIPTS = {"read": "read", "status": "status"}

def kind(exc):
    return next((cls.__name__ for cls in KINDS if isinstance(exc, cls)), type(exc).__name__)

def next_step(name):
    steps = ONCE["script"].get(name) or []
    return steps.pop(0) if len(steps) > 1 else (steps[0] if steps else {})

def answer(entry):
    if "raise" in entry:
        cls, message = entry["raise"]
        if cls == "Pending":
            raise landing.PendingRequiredChecks(*message)
        if cls == "Unknown":
            raise landing.UnknownRequiredChecks(*message)
        raise ERRORS[cls](message)
    return entry.get("return")

def record(*row):
    ONCE["calls"].append(list(row))

def head_of(value):
    return value.get("head") if isinstance(value, dict) else None

def forge(core_, a, operation, current=None, **kw):
    record("forge", operation, head_of(current), kw.get("attestation"), kw.get("timeout"),
           kw.get("deadline"), kw.get("recover_queue"), kw.get("verify_base") is not None,
           kw.get("merge_queue_checks"), kw.get("pending_checks"), kw.get("before_mutate") is not None)
    entry = next_step(SCRIPTS.get(operation, "mutate"))
    if operation in ("queue", "merge") and not entry.get("early"):
        if kw.get("verify_base") is not None and "verify" in entry:
            kw["verify_base"](*entry["verify"])
        if kw.get("before_mutate") is not None:
            kw["before_mutate"]()
    return answer(entry)

def state(target, *, retry_removed=None, timeout=None, deadline=None, on_retry_removed=None):
    record("state", target, retry_removed, timeout, deadline)
    entry = next_step("state")
    if on_retry_removed is not None:
        for event in entry.get("confirm", ()):
            on_retry_removed(event)
    return tuple(answer(entry))

def closing(target, *, expected_head=None, expected_base_ref=None, **kw):
    record("closing", target, expected_head, expected_base_ref)
    got = answer(next_step("closing"))
    return [] if got is None else got

def effect(core_, *, live=None):
    record("effect", head_of(live))
    answer(next_step("effect"))

def read_json(path):
    record("read", path)
    return answer(next_step("marker" if "/land-attempt." in path else "admission"))

def atomic(path, text, **kw):
    record("write", path, text)
    answer(next_step("write"))

def unlink(path, *args, **kw):
    record("unlink", path)
    answer(next_step("unlink"))

def makedirs(path, *args, **kw):
    record("makedirs", path)

@contextlib.contextmanager
def sqlite_lock(path, blocking=True):
    record("lock", path)
    got = next_step("lock").get("return")
    if got == "unusable":
        raise OSError(16, "Device or resource busy")
    yield got != "busy"

def sleep(seconds):
    record("sleep", seconds)
    WORLD.now += seconds

def recheck(core_, a, ledger_path, *, deadline=None, **kw):
    record("recheck", ledger_path, deadline)
    return ONCE["gate"].hold("review", "hold landing; ledger moved") if answer(next_step("recheck")) else None

def fix(a, repo_dir, repo, ref, base=None, head=None, **kw):
    return "fix " + json.dumps([repo_dir, repo, ref, base, head])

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
landing.github_landing_state = state
landing.github_closing_issues = closing
base.recheck_ledger_before_execution = recheck
orch._sibling_module("orch_identity_admission").validate_effect = effect
orch._sibling_module("orch_identity_shadow_router").observe_landing_execution = lambda *a, **kw: None
orch._sibling_module("orch_worktrees").landing_advice = advice
core._read_json = read_json
core._atomic_text = atomic
core._sqlite_lock = sqlite_lock
core._review_fix_command = fix
core._default_repo_dir = lambda directory=".": "repo" if directory == "." else directory
time.sleep = sleep
# boundedLock and the fake locks beside it poll every 50 ms, so Python's jittered backoff is pinned
# to that here: an infinite jitter makes each poll ask for all that remains of the deadline.
import types
base.random = types.SimpleNamespace(uniform=lambda low, high: float("inf"))
base.time = types.SimpleNamespace(monotonic=lambda: time.monotonic(),
                                  sleep=lambda remaining: sleep(min(0.05, remaining)))
os.environ["HOME"] = "/home/u"
os.environ.pop("AGENT_ORCHESTRATION_ASSETS", None)
PLAIN = (str, bool, int, float, list, dict)
REAL = (os.unlink, os.makedirs, os.path.realpath)

def run_once(op, ns):
    os.unlink, os.makedirs = unlink, makedirs
    os.path.realpath = lambda path, *args, **kw: "/real/" + os.fspath(path)
    os.environ.update(op["env"])
    try:
        return once._execute_one_call(core, ns, dict(op["current"]), op["useQueue"], op["attestation"],
                                      ONCE["gate"], inputs=op["inputs"])
    finally:
        os.unlink, os.makedirs, os.path.realpath = REAL
        for key in op["env"]:
            os.environ.pop(key, None)

def once_call(op, item):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            ns = parser.parse_args(op["argv"])
    except (SystemExit, Exception):
        return ["argv-error"]
    for key, value in op["set"].items():
        setattr(ns, key, value)
    ns._admission_path = op["ledger"] + ".landing-" + core._landing_fingerprint(op["rawTarget"]) + ".json"
    entry = {k: v for k, v in vars(ns).items() if v is None or isinstance(v, PLAIN)}
    ONCE.update(calls=[], script={k: list(v) for k, v in op["script"].items()}, gate=Gate())
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            result = ["rc", run_once(op, ns)]
    except once._LandingSettled as settled:
        result = ["settled", str(settled)]
    except Exception as exc:
        result = ["raise", kind(exc), str(exc)]
    writes = [vars(ns).get(key, "<unset>") for key in WRITES]
    gate = ONCE["gate"]
    return [entry, result, gate.events, gate.inputs is None, writes, ONCE["calls"], out.getvalue().splitlines()]

EXTRA.update(once=once_call)
`;
