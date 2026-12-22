// The Python oracle for the landing preflight: `_landing_inputs` with the forge range read, the
// target facts (X2), the checkout compatibility, the review options and the identity policy faked
// the same way on both sides. `preflight.process.test.ts` runs it over the corpus.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { Defer, expandUser } from "../review/report-text.ts";
import {
  forgeRef,
  hold,
  landCheckCommand,
  landingInputs,
  LandingError,
  LandingTimeout,
  normalizeCanonicalTarget,
  optStr,
} from "./entry.ts";
import type {
  ForgeRange,
  Json,
  JsonObject,
  LandArgs,
  LandingInputs,
  LandingStop,
  PreflightFacts,
  Target,
} from "./entry.ts";
import { root } from "./policy-oracle.process.test.ts";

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

def read_file(files, path):
    if path not in files:
        raise OSError(path)
    if files[path] == "<invalid>":
        raise ValueError(path)
    raw = files[path]
    return json.loads(raw["$json"]) if isinstance(raw, dict) and isinstance(raw.get("$json"), str) else raw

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
                                                   check_preflight_receipt=preflight_receipt),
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

export const GATE = "/b5-oracle/gate.json";
/** The oracle's `expanduser`: `~` is /home/oracle and `~name/...` is /home/name/..., as a password
 * database would answer. The TypeScript reader expands with the real `expandUser`, which defers. */
export const expand = (path: string): string => {
  if (path === "~" || path.startsWith("~/")) return "/home/oracle" + path.slice(1);
  const slash = path.indexOf("/");
  return path.startsWith("~") && slash > 1
    ? `/home/${path.slice(1, slash)}${path.slice(slash)}`
    : path;
};

/** The target facts `gather` returns, in the oracle's field names. */
export type TargetCell = {
  remote: string | null;
  head: string | null;
  base: string | null;
  branch: string | null;
  tip: string | null;
  fresh: boolean;
  policy: JsonObject;
  error: string;
  warnings: readonly string[];
  kind: string;
  cap: JsonObject;
  skill: string | null;
  range: string;
  timed_out: boolean;
};
/** `admit`: null admits; otherwise the lines it prints, then a ValueError or a hold. */
export type AdmitCell = null | { print?: readonly string[]; raise?: string; hold?: string };
/** One preflight cell: every fake read's answer. */
export type Cell = {
  item: { repo: string; itemId: string };
  raw: JsonObject;
  view: JsonObject;
  reconcile: string | null;
  read: ForgeRange | string;
  review_base: string;
  links: Record<string, string>;
  files: Record<string, Json>;
  missing: string;
  target: TargetCell;
  compat: { warnings: readonly string[]; hold: string | null };
  options: JsonObject;
  admit: AdmitCell;
  identity: JsonObject | string;
};

export const sha = (char: string): string => char.repeat(40);
export const T = "github.com/o/r#12";
export const STATE: ForgeRange = {
  repo: "github.com/o/r",
  target: T,
  base: sha("c"),
  base_ref: "main",
  head: sha("a"),
};
export const SAVED = { version: 1, decision: "land" };
export const RECEIPT_FILE = "/home/oracle/r.json";
export const TARGET: TargetCell = {
  remote: "origin",
  head: sha("a"),
  base: sha("b"),
  branch: "main",
  tip: sha("c"),
  fresh: true,
  policy: { Mark: "target" },
  error: "",
  warnings: [],
  kind: "",
  cap: { Mark: "cap" },
  skill: null,
  range: "",
  timed_out: false,
};
/** An admitted cell: every read answers, nothing holds. */
export const BASE: Cell = {
  item: { repo: STATE.repo, itemId: "12" },
  raw: {},
  view: {},
  reconcile: null,
  read: STATE,
  review_base: sha("b"),
  links: {},
  files: { [RECEIPT_FILE]: SAVED },
  missing: "git -C /repo remote -v",
  target: TARGET,
  compat: { warnings: [], hold: null },
  options: { on_cap: "final-review", post_cap_fix_review: "never" },
  admit: null,
  identity: { "Repo-name": "repo-a" },
};

export function toYaml(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(toYaml);
  if (typeof value === "object" && value !== null)
    return new Map(Object.entries(value).map(([key, entry]) => [key, toYaml(entry)]));
  return value as YamlValue;
}

const targetOf = (t: TargetCell): Target => ({
  remote: t.remote,
  head: t.head,
  base: t.base,
  branch: t.branch,
  tip: t.tip,
  fresh: t.fresh,
  policy: t.policy,
  error: t.error,
  warnings: t.warnings,
  reason: "",
  fix: "",
  setup: "",
  kind: t.kind,
  moved: false,
  adapter: false,
  resolve: "",
  ask: "",
  capPolicy: t.cap,
  skillHold: t.skill,
  rangeError: t.range,
  timedOut: t.timed_out,
});

/**
 * The part of the `readJson` contract these cells reach: an integral number written with a fraction
 * or an exponent is a float to Python's `json.loads` but not to `JSON.parse`, so the reader defers.
 */
function readText(text: string): Json {
  let quoted = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at] ?? "";
    if (quoted) {
      if (char === "\\") at++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "-" || (char >= "0" && char <= "9")) {
      let end = at;
      while (end < text.length && "+-.eE0123456789".includes(text[end] ?? "")) end++;
      const literal = text.slice(at, end);
      const float = literal.includes(".") || literal.toLowerCase().includes("e");
      if (float && Number.isInteger(Number(literal)))
        throw new Defer(`${literal} is a float in Python`);
      at = end - 1;
    }
  }
  return JSON.parse(text) as Json;
}

/** A cell file: a parsed value, `<invalid>`, `<bug>`, or `{"$json": text}` that each side parses. */
function readFile(files: Record<string, Json>, path: string): Json {
  if (!(path in files)) throw new Error(`no such file: ${path}`);
  const value = files[path] ?? null;
  if (value === "<invalid>") throw new SyntaxError(path);
  if (value === "<bug>") throw new TypeError(path);
  const raw =
    typeof value === "object" && !Array.isArray(value)
      ? (value as JsonObject | null)?.["$json"]
      : undefined;
  return typeof raw === "string" ? readText(raw) : value;
}

/** P10 as the fake range reader answers it, with Python's live-range check after the read. */
function prepared(c: Cell, calls: unknown[], a: LandArgs, once: boolean, saved: unknown) {
  calls.push(["read", a["target"] ?? null, a["adapter"] ?? null, once]);
  if (c.read === "<timeout>") throw new LandingTimeout("wait-checks budget expired");
  if (typeof c.read === "string") throw new LandingError(c.read);
  if (saved !== null) calls.push(["receipt", saved]);
  const [base, head] = [c.review_base, c.read.head];
  for (const [value, live] of [
    [optStr(a, "base"), base],
    [optStr(a, "head"), head],
  ] as const)
    if (value !== undefined && value.toLowerCase() !== live) {
      const command = landCheckCommand(a, ["--base", base, "--head", head], ["base", "head"]);
      throw new LandingError(`live review range is ${base}..${head}; rerun with ${command}`);
    }
  return { a: { ...a, base, head }, prepared: { item: c.item, state: c.read } };
}

function factsFor(c: Cell, calls: unknown[], emit: (line: string) => void): PreflightFacts {
  return {
    target: {
      gather: (a, state) => {
        const fields = [a["target"], a["adapter"], a["head"]].map((value) => value ?? null);
        calls.push(["gather", ...fields, state?.head ?? null]);
        return targetOf(c.target);
      },
      admit: (a) => {
        calls.push(["admit", a["risk"] ?? null, a["base"] ?? null, a["head"] ?? null]);
        if (c.admit === null) return undefined;
        for (const line of c.admit.print ?? []) emit(line);
        if (c.admit.raise !== undefined) throw new LandingError(c.admit.raise);
        return hold("target-tip-unknown", c.admit.hold ?? null);
      },
    },
    reconcileMergedReceipt: () => {
      calls.push(["reconcile"]);
      return c.reconcile === null ? null : hold("receipt-or-forge", c.reconcile);
    },
    prepare: (a, once, saved) => prepared(c, calls, a, once, saved),
    reportForgeCi: (state) => calls.push(["ci", state.head, GATE]),
    missingTarget: () => {
      calls.push(["missing"]);
      return c.missing;
    },
    realpath: (path) => {
      const full = expand(path);
      return c.links[full] ?? (full.startsWith("/") ? full : `/b5-oracle/cwd/${full}`);
    },
    checkoutCompatibility: () => {
      calls.push(["compat", true]);
      return c.compat;
    },
    reviewOptions: (policy) => {
      calls.push(["options", policy["Mark"] ?? null]);
      return c.options;
    },
    identityPolicy: (tip) => {
      calls.push(["identity", tip]);
      if (c.identity === "<timeout>") throw new LandingTimeout("identity read timed out");
      if (typeof c.identity === "string") throw new LandingError(c.identity);
      return c.identity;
    },
  };
}

/** Runs the TypeScript preflight on a namespace and a cell, with the cell's fakes. */
export function runPreflight(
  ns: LandArgs,
  c: Cell,
): { result: LandingInputs | LandingStop; lines: string[]; calls: unknown[] } {
  const calls: unknown[] = [];
  const lines: string[] = [];
  const emit = (line: string) => lines.push(line);
  const result = landingInputs({
    a: ns,
    repoDir: root,
    ledgerRealpath: GATE,
    assets: toYaml(c.view) as YamlMap,
    readJson: (path) => readFile(c.files, expandUser(path, "/home/oracle")),
    emit,
    facts: factsFor(c, calls, emit),
  });
  return { result, lines, calls };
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
