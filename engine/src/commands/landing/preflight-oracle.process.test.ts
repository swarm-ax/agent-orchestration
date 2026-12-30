// The Python oracle for the landing preflight: `_landing_inputs` with the forge range read, the
// target facts (X2), the checkout compatibility, the review options and the identity policy faked
// the same way on both sides. `preflight.process.test.ts` runs it over the corpus.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { Defer } from "../review/report-text.ts";
import { forgeRef, normalizeCanonicalTarget } from "./entry.ts";
import type { LandArgs } from "./entry.ts";
import { root, runPreflight } from "./preflight-fake.test.ts";
import type { Cell } from "./preflight-fake.test.ts";
export {
  BASE,
  expand,
  GATE,
  RECEIPT_FILE,
  runPreflight,
  SAVED,
  STATE,
  T,
  TARGET,
} from "./preflight-fake.test.ts";
export type { AdmitCell, Cell, TargetCell } from "./preflight-fake.test.ts";
export { sha, toYaml } from "./target-fake.test.ts";

const reference = String.raw`
import argparse, contextlib, io, json, os, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
parser = orch._sibling_module("orch_cli").build_parser(core)
landing_policy = orch._sibling_module("orch_landing_policy")
preflight = orch._sibling_module("orch_landing_preflight")
review_policy = orch._sibling_module("orch_review_policy")
gate_target = orch._sibling_module("orch_gate_target")
identity_preflight = orch._sibling_module("orch_gate_identity_preflight")
once = orch._sibling_module("orch_landing_once")
real_sibling = orch._sibling_module
GATE = "/b5-oracle/gate.json"
noop = lambda *args, **kwargs: None

def expand(path):
    if path == "~" or path.startswith("~/"):
        return "/home/oracle" + path[1:]
    slash = path.find("/")
    return "/home/" + path[1:slash] + path[slash:] if path.startswith("~") and slash > 1 else path

class Gate:
    def __init__(self):
        self.path, self.last_reason, self.records = GATE, None, []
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

def parse(argv):
    try:
        return parser.parse_args(argv)
    except (SystemExit, Exception):
        return None

def plain(ns):
    return {k: v for k, v in vars(ns).items() if v is None or isinstance(v, (str, bool, int, list))}

def file_value(raw):
    """A cell file: {"$json": text} or {"$bytes": hex} is read as open(encoding="utf-8") and json.load do."""
    if isinstance(raw, dict) and isinstance(raw.get("$json"), str):
        return json.loads(raw["$json"])
    if isinstance(raw, dict) and isinstance(raw.get("$bytes"), str):
        return json.loads(bytes.fromhex(raw["$bytes"]).decode("utf-8"))
    return raw

def read_file(files, path):
    if path not in files:
        raise OSError(path)
    if files[path] == "<invalid>":
        raise ValueError(path)
    if files[path] == "<runtime>":
        raise RuntimeError(path)
    return file_value(files[path])

def fakes(c, calls):
    def reconcile(core, a, repo_dir, gate):
        calls.append(["reconcile"])
        return None if c["reconcile"] is None else gate.hold("receipt-or-forge", c["reconcile"])
    def missing_target(core, a, root):
        calls.append(["missing"])
        a._landing_recovery = c["missing"]
    def preflight_receipt(core, a, root, item, current, coordinates, saved, fresh):
        calls.append(["receipt", saved])
    def gather(core, a, root, assets, *, state=None):
        calls.append(["gather", a.target, a.adapter, a.head, None if state is None else state["head"]])
        t = c["target"]
        return gate_target.Target(t["remote"], t["head"], t["base"], branch=t["branch"], tip=t["tip"], fresh=t["fresh"],
                                  effective=json.dumps(t["policy"]), error=t["error"], warnings=tuple(t["warnings"]),
                                  kind=t["kind"], cap_policy=json.dumps(t["cap"]), skill_hold=t["skill"],
                                  range_error=t["range"], timed_out=t["timed_out"])
    def admit(core, a, target, gate, replay, repo_dir):
        calls.append(["admit", a.risk, a.base, a.head])
        r = c["admit"]
        if r is None:
            return None
        for line in r.get("print", []):
            print(line)
        if "raise" in r:
            raise ValueError(r["raise"])
        return gate.hold("target-tip-unknown", r["hold"])
    def report_compatibility(core, repo_dir, loaded=None, *, gate=False, seen=None):
        calls.append(["compat", gate])
        for message in c["compat"]["warnings"]:
            print(f"warning: {message}")
        return c["compat"]["hold"]
    siblings = {
        "orch_landing_queue_receipt": types.SimpleNamespace(reconcile_merged_github_receipt=reconcile),
        "orch_landing_once": types.SimpleNamespace(missing_target=missing_target, receipt_preflight=once.receipt_preflight),
        "orch_landing_base": types.SimpleNamespace(ensure_commits_local=lambda *args, **kwargs: (),
                                                   check_preflight_receipt=preflight_receipt,
                                                   LandingLockUnusable=real_sibling("orch_landing_base").LandingLockUnusable),
        "orch_identity_shadow_router": types.SimpleNamespace(observe_landing_preflight=noop),
        "orch_gate_target": types.SimpleNamespace(gather=gather, admit=admit),
        "orch_policy": types.SimpleNamespace(report_compatibility=report_compatibility),
    }
    def read_range(core, a, repo_dir, one_call):
        calls.append(["read", a.target, a.adapter, one_call])
        if c["read"] == "<timeout>":
            raise TimeoutError("wait-checks budget expired")
        if isinstance(c["read"], str):
            raise ValueError(c["read"])
        return core.ForgeItem(c["item"]["repo"], c["item"]["itemId"]), dict(c["read"])
    def load_policy(repo_dir, *args, base_tip=None, **kwargs):
        calls.append(["identity", base_tip])
        if c["identity"] == "<timeout>":
            raise TimeoutError("identity read timed out")
        if isinstance(c["identity"], str):
            raise ValueError(c["identity"])
        return {"parsed": c["identity"]}
    def review_options(core, assets, policy):
        calls.append(["options", policy.get("Mark")])
        return dict(c["options"])
    fake_os = types.SimpleNamespace(path=types.SimpleNamespace(
        realpath=lambda path: c["links"].get(path, path if path.startswith("/") else "/b5-oracle/cwd/" + path),
        expanduser=expand, commonpath=os.path.commonpath))
    core_fakes = dict(
        _sibling_module=lambda name: siblings.get(name) or real_sibling(name),
        _read_assets=lambda path: c["raw"], _asset_view=lambda raw: c["view"],
        _default_repo_dir=lambda path=None: path, _load_repo_policy=load_policy,
        _read_json=lambda path: read_file(c["files"], path),
    )
    pre_fakes = dict(_read_landing_range=read_range, os=fake_os,
                     resolve_review_base=lambda core, root, head, **kwargs: types.SimpleNamespace(base=c["review_base"]),
                     _report_landing_forge_ci=lambda core, state, path: calls.append(["ci", state["head"], path]))
    return core_fakes, pre_fakes, review_options

def inputs_op(argv, c):
    ns = parse(argv)
    if ns is None:
        return ["argv-error"]
    a, gate, calls, out = argparse.Namespace(**vars(ns)), Gate(), [], io.StringIO()
    core_fakes, pre_fakes, review_options = fakes(c, calls)
    with patched(orch, **core_fakes), patched(preflight, **pre_fakes), \
            patched(review_policy, _review_options=review_options), contextlib.redirect_stdout(out):
        result = landing_policy._landing_inputs(core, a, gate_factory=lambda *args, **kwargs: gate)
    tail = [out.getvalue().splitlines(), vars(a).get("_landing_recovery"), calls]
    if isinstance(result, int):
        return ["ns", plain(ns), ["stop", result, gate.last_reason, gate.records, *tail]]
    prepared = result.prepared
    fields = {
        "a": {name: getattr(a, name) for name in ("target", "adapter", "base", "head", "risk")},
        "missing": a._missing_pr_head, "receipt": result.receipt_mode, "local_tip": result.local_tip,
        "target_tip": result.target_tip, "local_remote": result.local_remote, "loaded": result.loaded,
        "prepared": None if prepared is None else [prepared.item.ref, prepared.state["head"]],
        "saved": None if prepared is None else prepared.saved, "kind": a._review_target.kind,
    }
    return ["ns", plain(ns), ["inputs", fields, *tail]]

def target_op(text):
    parsed = identity_preflight.normalize_canonical_target(text)
    return None if parsed is None else [parsed[0], parsed[3]]

OPS = {"inputs": inputs_op, "target": target_op}

def run(op):
    try:
        return ["ok", OPS[op[0]](*op[1:])]
    except Exception as exc:
        return ["crash", type(exc).__name__]

def finite(value):
    """NaN and the infinities as their repr, so JSON.parse can read the answer."""
    if isinstance(value, float) and (value != value or abs(value) == float("inf")):
        return repr(value)
    if isinstance(value, (list, tuple)):
        return [finite(item) for item in value]
    if isinstance(value, dict):
        return {key: finite(item) for key, item in value.items()}
    return value

print(json.dumps(finite([run(op) for op in json.load(sys.stdin)])))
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

function inputsOutcome(ns: LandArgs, c: Cell): unknown {
  const { result, lines, calls } = runPreflight(ns, c);
  if ("rc" in result) {
    if (result.action !== null) lines.push(`action: ${result.action}`);
    const records = result.recorded === null ? [] : [result.recorded];
    return ["stop", result.rc, result.lastReason, records, lines, result.recovery ?? null, calls];
  }
  const { a } = result;
  const names = ["target", "adapter", "base", "head", "risk"];
  const fields = {
    a: Object.fromEntries(names.map((name) => [name, a[name] ?? null])),
    missing: result.missingPrHead,
    receipt: result.receiptMode,
    local_tip: result.localTip,
    target_tip: result.targetTip,
    local_remote: result.localRemote,
    loaded: result.loaded,
    prepared:
      result.prepared === null
        ? null
        : [forgeRef(result.prepared.item), result.prepared.state.head],
    saved: result.saved,
    kind: result.target.kind,
  };
  return ["inputs", fields, lines, null, calls];
}

export type Op = readonly [string, ...unknown[]];

export function local(op: Op, want: unknown): unknown {
  try {
    if (Array.isArray(want) && want[0] === "crash") return ["crash"];
    if (op[0] === "target") {
      const parsed = normalizeCanonicalTarget(op[1]);
      return ["ok", parsed === null ? null : [parsed.authority, parsed.canonical]];
    }
    const answer = (want as unknown[])[1] as unknown[];
    if (answer[0] !== "ns") return ["ok", answer];
    const ns = answer[1] as LandArgs;
    return ["ok", ["ns", ns, inputsOutcome(ns, op[2] as Cell)]];
  } catch (error) {
    if (error instanceof Defer) return ["defer"];
    throw error;
  }
}
