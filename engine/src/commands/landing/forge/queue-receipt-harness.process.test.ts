// The F11 queue receipt oracle: one python3 runs each operation in its own directory (its cwd and
// HOME) with the real `orch_landing_queue_receipt` functions and the real CLI parser, and scripted
// fakes for the collaborators #617 ports elsewhere (the forge call, `_default_repo_dir`,
// `is_base_invariant`, `verify_live_range`, `validate_effect`, the attempt lock). Every fake call
// is recorded, so the TypeScript side, given the same script, must make the same calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** One scripted reply: a value, or an exception by Python class name and text. */
export type Step = {
  readonly return?: unknown;
  readonly raise?: readonly [string, string];
  /** Forge queue only: call `verify_base(base, blob)` when the caller passed one. */
  readonly verify?: readonly [unknown, unknown];
  /** Forge queue only: call `before_mutate()` when the caller passed one. */
  readonly mutate?: boolean;
};

export type Script = Readonly<Partial<Record<Fake, readonly Step[]>>>;
export type Fake = "forge" | "invariant" | "range" | "validate" | "before";

/** The setup both sides run before an operation, with paths relative to its directory. */
export type Prepare = {
  readonly dirs: readonly string[];
  readonly files: readonly (readonly [string, string])[];
  readonly links: readonly (readonly [string, string])[];
  /** Base64 bytes, or "dir", at the GitHub marker path of `current`. */
  readonly marker: string | null;
  /** Base64 bytes, or "dir", at the executable attempt path of `current`. */
  readonly attempt: string | null;
  readonly modes: readonly (readonly [string, number])[];
};

export type QueueOp = Prepare & {
  readonly kind: "github" | "executable" | "recover";
  readonly argv: readonly string[];
  /** JSON texts, so a value can be `NaN` or `1.0`. */
  readonly current: string;
  readonly live: string;
  readonly saved: string;
  readonly decision: string;
  readonly attestation: unknown;
  readonly land: unknown;
  readonly confirmation: unknown;
  readonly options: {
    readonly regime: string;
    readonly merged: unknown;
    readonly reviewed: unknown;
    readonly repoDir: string | null;
    readonly blob: unknown;
    readonly before: boolean;
  };
  readonly script: Script;
};

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const oracle = String.raw`
import base64, contextlib, io, json, os, sys
sys.path.insert(0, os.path.abspath("skills/agent-orchestration/scripts"))
import orch
core = orch._review_outcome.args[0]
parser = orch._sibling_module("orch_cli").build_parser(core)
base = orch._sibling_module("orch_landing_base")
qr = orch._sibling_module("orch_landing_queue_receipt")
landing = orch._sibling_module("orch_landing")
admission = orch._sibling_module("orch_identity_admission")
router = orch._sibling_module("orch_identity_shadow_router")
req = json.load(sys.stdin)

class Hold(Exception):
    pass

RAISE = {"LandingRetry": landing.LandingRetry, "QueueOutcomeUnknown": landing.QueueOutcomeUnknown,
         "UnknownRequiredChecks": landing.UnknownRequiredChecks, "ValueError": ValueError,
         "OSError": OSError, "Hold": Hold}
NAMED = {"LandingRetry", "QueueOutcomeUnknown", "UnknownRequiredChecks", "PendingRequiredChecks",
         "FailedRequiredChecks", "Hold"}
STATE = {"calls": [], "script": {}}

def kind(exc):
    if type(exc).__name__ in NAMED:
        return type(exc).__name__
    for cls in (OSError, KeyError, TypeError, ValueError):
        if isinstance(exc, cls):
            return cls.__name__
    return type(exc).__name__

def text(exc):
    return str(exc)

def record(*entry):
    STATE["calls"].append(list(entry))

def step(name):
    steps = STATE["script"].get(name)
    return steps.pop(0) if steps else {}

def fail(entry):
    if "raise" in entry:
        name, message = entry["raise"]
        raise RAISE[name](message)

def shown(item):
    return None if item is None else [item.repo, item.item_id]

def forge(a, operation, current=None, **kw):
    entry = step("forge")
    record("forge", operation, current, {
        "attestation": kw.get("attestation"), "recover_queue": kw.get("recover_queue", False),
        "pending_checks": list(kw.get("pending_checks", ())),
        "merge_queue_checks": kw.get("merge_queue_checks"),
        "verify_base": kw.get("verify_base") is not None,
        "before_mutate": kw.get("before_mutate") is not None})
    if "verify" in entry and kw.get("verify_base") is not None:
        kw["verify_base"](*entry["verify"])
    if entry.get("mutate") and kw.get("before_mutate") is not None:
        kw["before_mutate"]()
    fail(entry)
    return entry.get("return")

def invariant(_core, repo_dir, **kw):
    record("invariant", dict(kw, repo_dir=repo_dir, item=shown(kw["item"])))
    entry = step("invariant")
    return entry.get("return", [True, ""])

def verify_range(_core, repo_dir, current, live, **kw):
    record("range", repo_dir, current, live, dict(kw, item=shown(kw["item"]), retry_exc=kw["retry_exc"].__name__))
    entry = step("range")
    fail(entry)
    return entry.get("return", live)

def validate(_core, *, live=None):
    record("validate", live)
    fail(step("validate"))

@contextlib.contextmanager
def lock(path, *args, blocking=True):
    record("lock", path)
    try:
        yield None if blocking else True
    finally:
        record("unlock", path)

def repo_dir(directory=None):
    record("repo", directory)
    return f"default:{directory}"

def before():
    record("before")
    fail(step("before"))

core._landing_forge_call = forge
core._sqlite_lock = lock
core._default_repo_dir = repo_dir
base.is_base_invariant = invariant
base.verify_live_range = verify_range
admission.validate_effect = validate
router.observe_landing_execution = lambda *args, **kw: None

def place(path, what):
    if what == "dir":
        os.makedirs(path, exist_ok=True)
    else:
        with open(path, "wb") as fh:
            fh.write(base64.b64decode(what))

def prepare(ns, op, current):
    for path in op["dirs"]:
        os.makedirs(path, exist_ok=True)
    for target, path in op["links"]:
        os.symlink(target, path)
    for path, data in op["files"]:
        place(path, data)
    for key, where in (("marker", lambda: qr._github_marker_path(core, ns, current)),
                       ("attempt", lambda: qr._attempt_path(ns, current))):
        if op[key] is not None:
            try:
                place(where(), op[key])
            except Exception:
                pass
    for path, mode in op["modes"]:
        os.chmod(path, mode)

def call(ns, op, current):
    o = op["options"]
    kw = dict(regime=o["regime"], merged_result_check=o["merged"], reviewed_base=o["reviewed"],
              repo_dir=o["repoDir"], expected_policy_blob=o["blob"],
              before_mutate=before if o["before"] else None)
    live, decision = json.loads(op["live"]), json.loads(op["decision"])
    if op["kind"] == "github":
        return qr.queue_with_github(core, ns, current, live, decision, op["attestation"], op["land"], **kw)
    if op["kind"] == "executable":
        saved = json.loads(op["saved"])
        return qr.queue_with_executable(core, ns, current, live, saved, decision, op["attestation"], **kw)
    return list(qr._recover_queue_status(core, ns, current, op["confirmation"]))

def run(index, op):
    here = os.path.join(req["root"], f"op{index}")
    os.makedirs(here)
    os.chdir(here)
    os.environ["HOME"] = here
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            ns = parser.parse_args(op["argv"])
    except (SystemExit, Exception):
        return ["argv-error"]
    plain = {k: v for k, v in vars(ns).items() if v is None or isinstance(v, (str, bool, int, list))}
    current = json.loads(op["current"])
    prepare(ns, op, current)
    STATE["calls"], STATE["script"] = [], {k: list(v) for k, v in op["script"].items()}
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            result = ["ok", call(ns, op, current)]
    except Exception as exc:
        result = ["raise", kind(exc), text(exc)]
    return [plain, result, out.getvalue(), STATE["calls"]]

print(json.dumps([run(index, op) for index, op in enumerate(req["ops"])]))
`;

/** Python's `[namespace, outcome, stdout, calls]` (or `["argv-error"]`) per op, as JSON text. */
export function python(ops: readonly QueueOp[], dir: string): string {
  const run = spawnSync("python3", ["-c", oracle], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: dir, AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify({ root: dir, ops }),
    maxBuffer: 1 << 28,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

/** The setup `prepare` runs on the TypeScript side; `where` names the marker and attempt paths. */
export function prepare(
  here: string,
  op: Prepare,
  where: { readonly marker: () => string; readonly attempt: () => string },
): void {
  const at = (path: string) => resolve(here, path);
  const place = (path: string, what: string) => {
    if (what === "dir") mkdirSync(path, { recursive: true });
    else writeFileSync(path, Buffer.from(what, "base64"));
  };
  for (const path of op.dirs) mkdirSync(at(path), { recursive: true });
  for (const [target, path] of op.links) symlinkSync(target, at(path));
  for (const [path, data] of op.files) place(at(path), data);
  for (const key of ["marker", "attempt"] as const) {
    const what = op[key];
    if (what === null) continue;
    try {
      place(at(where[key]()), what);
    } catch {
      // Python skips a placement it cannot make, and so does this side.
    }
  }
  for (const [path, mode] of op.modes) chmodSync(at(path), mode);
}
