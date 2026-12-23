// The F16 oracle: one python3 runs a list of CI report operations with the real
// `orch_landing_preflight` functions. The cache lock, its read and write, and the GitHub check
// evidence are recording fakes (the read and write call the real `core` helpers on a temp tree), so
// both sides must make the same calls in the same order, the lock's release included.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** One operation, run from its own directory `dir` (with `HOME` there), as both sides read it;
 * consecutive operations may share a directory, so a later one sees an earlier one's cache. */
export type CiOp = { readonly dir: string } & (
  | {
      readonly kind: "report";
      readonly state: string;
      readonly draftSkipsOnly: boolean;
      readonly landingAdvisory: boolean;
    }
  | {
      readonly kind: "review";
      readonly path: string | null;
      readonly ref: string;
      readonly head: string | null;
    }
  | {
      readonly kind: "landing";
      readonly ledger: string;
      readonly state: string;
      readonly limit: string | null;
      readonly full: boolean;
      readonly lock: string | null;
    }
  | {
      readonly kind: "github";
      readonly item: readonly [string, string];
      readonly state: string;
      readonly cached: readonly [readonly [string, string], string, unknown] | null;
      readonly evidence: readonly [unknown, string | null];
      readonly deadline: number | null;
    }
  | { readonly kind: "setup"; readonly args: readonly string[] }
);

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const oracle = String.raw`
import base64, contextlib, io, json, os, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
pre = orch._sibling_module("orch_landing_preflight")
landing = orch._sibling_module("orch_landing")
ForgeItem = orch._sibling_module("orch_forge").ForgeItem
req = json.load(sys.stdin)
STATE = {"calls": [], "lock": None, "evidence": None}

def record(*entry):
    STATE["calls"].append(list(entry))

def kind(exc):
    for cls in (OSError, KeyError, TypeError, ValueError):
        if isinstance(exc, cls):
            return cls.__name__
    return type(exc).__name__

real_read, real_write = core._read_json, core._atomic_text

def read(path):
    record("read", path)
    return real_read(path)

def write(path, text, **kw):
    record("write", path, kw.get("mode"))
    return real_write(path, text, **kw)

@contextlib.contextmanager
def lock(path, *args, **kw):
    record("lock", path)
    if STATE["lock"] is not None:
        raise OSError(STATE["lock"])
    try:
        yield True
    finally:
        record("unlock", path)

def evidence(item, head, *, deadline=None):
    record("evidence", [item.repo, item.item_id], head, deadline)
    return STATE["evidence"]

core._read_json, core._atomic_text, core._file_lock, core._sqlite_lock = read, write, lock, lock
landing.github_check_evidence = evidence

def setup(op, *args):
    if op == "raw":
        with open(args[0], "wb") as fh:
            fh.write(base64.b64decode(args[1]))
    elif op == "mkdir":
        os.makedirs(args[0], exist_ok=True)
    elif op == "symlink":
        os.symlink(args[0], args[1])
    elif op == "chmod":
        os.chmod(args[0], int(args[1]))

def report(op):
    failures, advisories, red = pre._report_forge_ci(
        json.loads(op["state"]), draft_skips_only=op["draftSkipsOnly"],
        landing_advisory=op["landingAdvisory"], emit=print)
    return [failures, list(advisories.items()), red]

def review(op):
    failures, fixes, red = pre._review_forge_ci(core, op["path"], op["ref"], op["head"], emit=print)
    return [failures, fixes, red]

def landing_ci(op):
    if op["limit"] is None:
        os.environ.pop("AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT", None)
    else:
        os.environ["AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT"] = op["limit"]
    core._FULL, STATE["lock"] = op["full"], op["lock"]
    pre._report_landing_forge_ci(core, json.loads(op["state"]), op["ledger"])
    return None

def github(op):
    replay = types.SimpleNamespace()
    if op["cached"] is not None:
        item, head, checks = op["cached"]
        replay._github_check_rollup = (ForgeItem(*item), head, checks)
    STATE["evidence"] = tuple(op["evidence"])
    state = json.loads(op["state"])
    prepared = types.SimpleNamespace(item=ForgeItem(*op["item"]), state=state)
    pre._report_github_landing_ci(core, replay, prepared, deadline=op["deadline"])
    item, head, checks = replay._github_check_rollup
    return [state.get("checks", "missing"), [[item.repo, item.item_id], head, checks]]

OPS = {"report": report, "review": review, "landing": landing_ci, "github": github}

def run(op):
    here = os.path.join(req["cwd"], op["dir"])
    os.makedirs(here, exist_ok=True)
    os.chdir(here)
    os.environ["HOME"] = here
    if op["kind"] == "setup":
        setup(*op["args"])
        return ["setup"]
    STATE["calls"] = []
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            value = OPS[op["kind"]](op)
        result = ["ok", value]
    except Exception as exc:
        result = ["raise", kind(exc), str(exc)]
    return [result, out.getvalue(), STATE["calls"]]

print(json.dumps([run(op) for op in req["ops"]]))
`;

/** Python's outcomes for `ops` under `cwd`, as the JSON text it prints. */
export function python(ops: readonly CiOp[], cwd: string): string {
  const run = spawnSync("python3", ["-c", oracle], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: cwd, PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify({ cwd, ops }),
    maxBuffer: 1 << 28,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}
