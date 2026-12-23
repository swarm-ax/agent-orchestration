// Seeded operations for the one-call admission differential. Each op calls one entry point of
// `orch_landing_once`:
// - `_confirm_admission`, `_github_landing_state`, `_adapter_admission` or `_removed_from_queue`;
// - `confirm_reviewed_status` or `revalidate_settled`.
// Each op holds a land-check namespace, the entry point's arguments and a script for every fake.
// ADMISSION_CALLS is the Python for base-world-harness's oracle, which runs every op on an empty git
// world: no admission function runs git.
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

/** A fake's answer: a value, or an error by its Python class and message; `confirm` lists the
 * removal ids GitHub's state hands to `on_retry_removed`. */
export type Step = {
  readonly return?: unknown;
  readonly raise?: readonly [string, string];
  readonly confirm?: readonly unknown[];
};
export type Fake = "read" | "write" | "forge" | "effect" | "state" | "closing";
export type Entry = "confirm" | "github" | "adapter" | "removed" | "reviewed" | "settled";

export type AdmissionOp = {
  readonly kind: "admission";
  readonly target: null;
  readonly world: { readonly local: []; readonly reads: object; readonly fetches: object };
  readonly cache: false;
  readonly gitDeadline: null;
  readonly entry: Entry;
  readonly argv: readonly string[];
  readonly set: Readonly<Record<string, unknown>>;
  readonly rawTarget: string | null;
  readonly ledger: string;
  readonly status: string;
  readonly head: unknown;
  readonly branch: unknown;
  readonly reviewed: Readonly<Record<string, unknown>> | null;
  readonly state: Readonly<Record<string, unknown>>;
  readonly reason: unknown;
  readonly eventId: unknown;
  readonly timeout: number | null;
  readonly deadline: number | null;
  readonly review: {
    readonly required: unknown;
    readonly repo: unknown;
    readonly ref: unknown;
    readonly repoDir: string;
    readonly qualifying: unknown;
    readonly ready: readonly unknown[];
  };
  readonly previous: unknown;
  readonly script: Readonly<Partial<Record<Fake, readonly Step[]>>>;
};

export const [B, H, X] = ["1a", "2b", "3c"].map((pair) => pair.repeat(20)) as [
  string,
  string,
  string,
];
const REF = "github.com/o/r#12";
const ISSUES = [["github.com/o/r#1"], ["github.com/o/r#1", "github.com/o/r#2"], []];
// Non-ASCII ids Unicode assigned before 6.0, so every Python and the engine agree on them.
const IDS = [
  "ev-1",
  "ev-1",
  "r-2",
  "",
  null,
  "-x",
  "a\tb",
  7,
  "é",
  "ид",
  "\u{1F600}",
  "\u00a0x",
  "\ue000",
];
// The forge call's validation text for a read that is not a canonical range.
const INVALID_READ =
  "make the forge adapter return a canonical repo, matching target, base ref, and full base and head SHAs";

const once = (gen: Gen, odds: number, errors: readonly Step[], usual: Step): Step[] => [
  gen.next() < odds ? gen.pick(errors) : usual,
];
const rare = (gen: Gen, odds: number, usual: readonly unknown[], odd: readonly unknown[]) =>
  gen.pick(gen.next() < odds ? odd : usual);

/** The live range the preflight read. */
function range(gen: Gen, target: unknown): Record<string, unknown> {
  return {
    repo: "github.com/o/r",
    target,
    base: B,
    base_ref: "main",
    head: H,
    merge_queue: gen.next() < 0.8,
    linked_issues: gen.pick(ISSUES),
    draft: false,
  };
}

/** The namespace: the forge source, the reviewed range, a receipt and the fields the landing set. */
function namespace(gen: Gen, entry: Entry, target: string) {
  const adapters =
    entry === "github"
      ? ["github"]
      : entry === "adapter"
        ? ["/opt/adapter", "/opt/my adapter", "~/adapter"]
        : ["github", "/opt/adapter", "/opt/my adapter", "~/adapter", "/repo/tools/adapter"];
  const adapter = gen.pick(adapters);
  const argv = ["land-check", `--ref=${target}`, "--risk=high", `--target=${target}`];
  argv.push(`--adapter=${adapter}`, "--operation=merge", "--repo-name=github.com/o/r");
  if (entry === "settled" && gen.next() < 0.3) argv.push("--receipt=r.json");
  // A reviewed status needs the review rows to name `--base` and `--head` as given.
  const reviewed = entry === "reviewed";
  const heads = reviewed ? [H, H, H, H, X] : [H, H, H, H.toUpperCase(), X, null];
  const head = gen.pick<string | null>(gen.next() < 0.01 ? ["é"] : heads);
  if (head !== null) argv.push(`--head=${head}`);
  if (reviewed || gen.next() < 0.8) argv.push(`--base=${B}`);
  const set: Record<string, unknown> = {
    _linked_issues: gen.pick(ISSUES),
    retry_removed: gen.pick([null, null, "ev-1", "r-1"]),
    wait_checks: gen.pick([false, true, true, "yes"]),
    _wait_checks_deadline: gen.pick([1005.0, 1005.0, null]),
  };
  if (gen.next() < 0.08) set["repo"] = "/src/repo";
  if (gen.next() < 0.01) delete set["_linked_issues"];
  return { argv, set };
}

/** GitHub's state of the PR: its range, a status and its closing references or removal event. */
function githubState(gen: Gen): Step {
  if (gen.next() < 0.05) return { raise: ["ValueError", "check GitHub access to PR status"] };
  const status = gen.pick(["open", "open", "queued", "merged", "removed", "closed"]);
  const head = gen.pick([H, H, X]);
  const branch = gen.pick(["main", "main", "dev"]);
  const event = {
    reason: rare(gen, 0.04, ["conflict", "conflict", "", "冲突"], [7, true]),
    id: gen.pick(IDS),
  };
  const issues = status === "removed" ? event : gen.pick(ISSUES);
  const confirm = gen.pick([[], ["ev-1"], ["ev-1"], ["ev-1", "ev-2"], ["r-1"]]);
  return { return: [head, branch, status, issues], confirm };
}

/** The executable adapter's status of the live range. */
function adapterStatus(gen: Gen): Step {
  const roll = gen.next();
  if (roll < 0.08) return { raise: ["ValueError", "forge adapter status failed: boom"] };
  if (roll < 0.5)
    return {
      return: {
        status: gen.pick(["pending", "merged"]),
        head: rare(gen, 0.1, [H, H, H, X], ["zz", null, H.toUpperCase()]),
        base_ref: rare(gen, 0.1, ["main", "main", "dev"], [" \t", "", 7, "\u3000", "é"]),
      },
    };
  if (roll < 0.7)
    return {
      return: {
        status: "removed",
        reason: rare(gen, 0.15, ["flaky", "flaky"], ["  ", 7, "", "\u00a0\u2003", "冲突"]),
        removal_id: gen.pick(["r-1", "r-2", "", null, "-r", "é", "\ue000"]),
      },
    };
  if (roll < 0.97) return { return: { status: "not admitted" } };
  return { return: gen.pick([{ status: "?" }, 7, { head: H }]) };
}

/** The recorded range of a cached effect: the live one, one field off, or no canonical target. */
function approved(gen: Gen, live: Record<string, unknown>): unknown {
  const coordinates: Record<string, unknown> = {
    repo: live["repo"],
    target: live["target"],
    base: live["base"],
    base_ref: live["base_ref"],
    head: live["head"],
    merge_queue: live["merge_queue"],
    linked_issues: live["linked_issues"],
    draft: live["draft"],
  };
  const roll = gen.next();
  if (roll < 0.5) return coordinates;
  if (roll < 0.75) return { ...coordinates, [gen.pick(["head", "base", "draft"])]: X };
  return gen.pick([{ ...coordinates, target: "nope" }, { ...coordinates, target: 7 }, [], null]);
}

function admissionOp(gen: Gen): AdmissionOp {
  const entry = gen.pick<Entry>([
    "confirm",
    "confirm",
    "github",
    "github",
    "github",
    "adapter",
    "adapter",
    "adapter",
    "removed",
    "reviewed",
    "reviewed",
    "reviewed",
    "settled",
    "settled",
  ]);
  const target = gen.pick([REF, REF, REF, "gitlab.com/g/p#3"]);
  const { argv, set } = namespace(gen, entry, target);
  const state = range(gen, target);
  const reviewed =
    entry === "reviewed" || gen.next() < 0.5
      ? null
      : gen.pick([state, { ...state, head: X }, { ...state, base_ref: "dev" }]);
  if (entry === "github" && gen.next() < 0.01) set["target"] = 7;
  if (entry === "settled") {
    set["_approved_range"] = approved(gen, state);
    if (gen.next() < 0.02) set["json"] = true;
  }
  const live = gen.next() < 0.1 ? { ...state, head: X } : { ...state, checks: [] };
  const forge =
    entry === "settled"
      ? once(
          gen,
          0.08,
          [{ raise: ["ValueError", "forge read failed"] }, { raise: ["ValueError", INVALID_READ] }],
          {
            return: live,
          },
        )
      : [adapterStatus(gen)];
  const read = gen.pick<Step>([
    { return: { head: H, base_ref: "main" } },
    { return: {} },
    { return: [1] },
    { raise: ["OSError", "ENOENT"] },
    { raise: ["ValueError", "Expecting value"] },
  ]);
  const good = { base: B, head: H };
  return {
    kind: "admission",
    target: null,
    world: { local: [], reads: {}, fetches: {} },
    cache: false,
    gitDeadline: null,
    entry,
    argv,
    set,
    rawTarget: gen.pick([target, target, null]),
    ledger: gen.pick(["/led/ledger.jsonl", "/var/x/ledger.jsonl"]),
    status: gen.pick(["queued", "merged"]),
    head: gen.pick([H, H, X]),
    branch: gen.pick(["main", "main", "dev"]),
    reviewed,
    state,
    reason: rare(gen, 0.05, ["conflict", "冲突"], [7, null, ["x"], 1.5, { a: 1 }, true]),
    eventId: gen.pick(IDS),
    timeout: gen.pick([null, null, 2.5]),
    deadline: gen.pick([null, 1005.0]),
    review: {
      required: gen.pick([false, true, true]),
      repo: "github.com/o/r",
      ref: target,
      repoDir: gen.pick(["/checkout", "/repo"]),
      qualifying: gen.pick([
        null,
        {},
        { review: good },
        { review: good },
        { review: good },
        { review: { ...good, head: X } },
        { x: 1 },
      ]),
      ready: gen.pick([[good], [good], [good], [{ ...good, base: X }], [], [{ head: H }, good]]),
    },
    previous: { status: 0, stdout: "merged\n", stderr: "" },
    script: {
      read: [read],
      write: once(gen, 0.15, [{ raise: ["OSError", "EACCES"] }], {}),
      effect: once(gen, 0.08, [{ raise: ["ValueError", "identity changed"] }], {}),
      state: [githubState(gen)],
      forge,
      closing: once(gen, 0.05, [{ raise: ["ValueError", "check GitHub access"] }], {
        return: gen.pick(ISSUES),
      }),
    },
  };
}

export function admissionOperations(seed: number, count: number): AdmissionOp[] {
  const gen = generator(seed);
  return Array.from({ length: count }, () => admissionOp(gen));
}

/** The Python call for base-world-harness's oracle: the real `orch_landing_once` admission with its
 * real recovery commands, its collaborators faked as the op scripts them. It returns the namespace,
 * the outcome, the namespace writes, every fake call and the printed lines. */
export const ADMISSION_CALLS = String.raw`
import types
parser = orch._sibling_module("orch_cli").build_parser(core)
pre = orch._sibling_module("orch_landing_preflight")
landing = orch._sibling_module("orch_landing")
once = orch._sibling_module("orch_landing_once")
ADM = {}
KINDS = (OSError, KeyError, TypeError, AttributeError, ValueError)
WRITES = ("_landing_recovery", "_observed_landing", "_confirmed_retry_removed", "target", "adapter")

def kind(exc):
    return next((cls.__name__ for cls in KINDS if isinstance(exc, cls)), type(exc).__name__)

def next_step(name):
    steps = ADM["script"].get(name)
    return steps.pop(0) if steps else {}

def answer(entry):
    if "raise" in entry:
        cls, message = entry["raise"]
        raise {"ValueError": ValueError, "OSError": OSError}[cls](message)
    return entry.get("return")

def record(*row):
    ADM["calls"].append(list(row))

def head_of(value):
    return value.get("head") if isinstance(value, dict) else None

def forge(core_, a, operation, current=None, *, timeout=None, deadline=None, **kw):
    record("forge", operation, a.target, head_of(current), timeout, deadline)
    return answer(next_step("forge"))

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
    return answer(next_step("read"))

def atomic(path, text, **kw):
    record("write", path, text)
    answer(next_step("write"))

def fix(a, repo_dir, repo, ref, base=None, head=None, **kw):
    return "fix " + json.dumps([repo_dir, repo, ref, base, head])

class Gate:
    def __init__(self):
        self.events = []

    def hold(self, reason, action=None, *, record=True, **kw):
        self.events.append([reason, action, record])
        return 3

pre._landing_forge_call = forge
landing.github_landing_state = state
landing.github_closing_issues = closing
orch._sibling_module("orch_identity_admission").validate_effect = effect
core._read_json = read_json
core._atomic_text = atomic
core._review_fix_command = fix
core._default_repo_dir = lambda directory=".": "/repo" if directory == "." else directory
core._refs.current_change = lambda: None
os.path.realpath = lambda path, **kw: path
os.environ["HOME"] = "/home/u"
PLAIN = (str, bool, int, float, list, dict)

def run_entry(op, ns):
    e = op["entry"]
    if e == "confirm":
        return once._confirm_admission(core, ns, op["status"], op["head"], op["branch"], op["reviewed"])
    if e == "github":
        return list(once._github_landing_state(core, ns, reviewed=op["reviewed"], timeout=op["timeout"],
                                                deadline=op["deadline"]))
    if e == "adapter":
        return once._adapter_admission(core, ns, op["state"], reviewed=op["reviewed"], timeout=op["timeout"],
                                       deadline=op["deadline"])
    if e == "removed":
        return once._removed_from_queue(core, ns, op["reason"], op["eventId"])
    if e == "reviewed":
        r, gate = op["review"], Gate()
        preflight = types.SimpleNamespace(prepared=types.SimpleNamespace(state=op["state"]),
                                          repo_dir=r["repoDir"], gate=gate)
        policy = types.SimpleNamespace(required=r["required"], repo=r["repo"], ref=r["ref"])
        approval = types.SimpleNamespace(qualifying=r["qualifying"], ready=r["ready"])
        return ["hold", once.confirm_reviewed_status(core, ns, preflight, policy, approval), gate.events]
    return once.revalidate_settled(core, ns, op["previous"])

def admission_call(op, item):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            ns = parser.parse_args(op["argv"])
    except (SystemExit, Exception):
        return ["argv-error"]
    for key, value in op["set"].items():
        setattr(ns, key, value)
    ns._admission_path = op["ledger"] + ".landing-" + core._landing_fingerprint(op["rawTarget"]) + ".json"
    entry = {k: v for k, v in vars(ns).items() if v is None or isinstance(v, PLAIN)}
    ADM.update(calls=[], script={k: list(v) for k, v in op["script"].items()})
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            result = ["ok", run_entry(op, ns)]
    except once._LandingSettled as settled:
        result = ["settled", str(settled)]
    except Exception as exc:
        result = ["raise", kind(exc), str(exc)]
    writes = [vars(ns).get(key, "<unset>") for key in WRITES]
    return [entry, result, writes, ADM["calls"], out.getvalue().splitlines()]

EXTRA.update(admission=admission_call)
`;
