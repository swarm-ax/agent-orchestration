// The Python oracle for the landing policy: `_landing_policy_body` with its checkout, ledger, router
// and review-option reads faked the same way on both sides, and the repository name helpers it
// decides with. `policy.process.test.ts` runs it over the corpus.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { Defer } from "../review/report-text.ts";
import {
  aliasRepo,
  LandingError,
  landingPolicy,
  parseForgeItem,
  policyKey,
  repoAliases,
  repoKey,
  usesLandingForge,
  validRepoName,
  type ForgeRange,
  type Json,
  type JsonObject,
  type LandArgs,
  type LandingAdapter,
  type LandingStop,
  type PolicyFacts,
} from "./entry.ts";
import { PyOSError } from "./forge/errors.ts";

export const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const reference = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
parser = orch._sibling_module("orch_cli").build_parser(core)
policy = orch._sibling_module("orch_landing_policy")
identity = core._repo_identity
real_sibling = orch._sibling_module
QUERY = "query($owner: String!) { repository }"
UNSET = "<unset>"
noop = lambda *args, **kwargs: None

def stamp(value):
    return int(value.timestamp() * 1000) if hasattr(value, "timestamp") else value

class Gate:
    def __init__(self):
        self.repo = self.now = UNSET
        self.grants, self.calls = {}, []
    def hold(self, reason, action, record=True):
        self.calls.append([reason, action, record, stamp(self.repo), stamp(self.now), dict(self.grants)])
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

def parse(argv, extra):
    try:
        ns = parser.parse_args(argv)
    except (SystemExit, Exception):
        return None
    for name, value in extra.items():
        setattr(ns, name, value)
    return ns

def plain(ns):
    return {k: v for k, v in vars(ns).items() if v is None or isinstance(v, (str, bool, int, list))}

def reader(files):
    def read_json(path):
        if path not in files:
            raise OSError(path)
        return files[path]
    return read_json

ERRORS = {"<oserror>": OSError, "<valueerror>": ValueError, "<unicodeerror>": UnicodeError}

def fakes(c, calls, view):
    def admission_hold(core, repo=None, path=None, reader=None):
        calls.append(["admission", repo])
        return c["admission"]
    def ensure_bundle(core, reader=None):
        if c["bundle"] is None:
            return None
        code = "label_conflict" if c["bundle"]["conflict"] else "other"
        snapshot = types.SimpleNamespace(resolved_project=c["bundle"]["resolved"],
                                         unresolved_items=[types.SimpleNamespace(reason_code=code)])
        return types.SimpleNamespace(snapshot=snapshot)
    router = types.SimpleNamespace(configure_context=noop, admission_hold=admission_hold, ensure_bundle=ensure_bundle,
                                   observe_decision=noop, observe_legacy_owner=noop)
    def github_queue(item, branch, deadline=None):
        calls.append(["queue", item.repo, branch])
        return c["detection"]
    landing = types.SimpleNamespace(github_queue=github_queue, GITHUB_QUEUE_QUERY=QUERY)
    siblings = {"orch_identity_shadow_router": router, "orch_landing": landing}
    def project_options(repo_dir=None, **kwargs):
        if c["project"] == "<error>":
            raise core._policy_module.PolicyReadError("unreadable")
        return c["project"]
    def checkout_identity(core, repo_dir, *, base_tip, aliases, include_inferred=False, revision="HEAD"):
        calls.append(["checkout", base_tip])
        names = identity.IdentityNames()
        names.update(c["checkout"][0])
        names.inferred.update(c["checkout"][1])
        return names
    def ref_rows(core, path, ref, names, repo_dir, events, *, strict=False):
        calls.append(["rows", ref, strict])
        if isinstance(c["rows"], str):
            raise ERRORS[c["rows"]](c["rows"])
        names.update(c["rows"])
        return []
    def legacy_item_refs(value):
        if not isinstance(value, dict) or c["owners"] is None:
            return None
        return {f"label{i}": core.ForgeItem.parse(key) for i, key in enumerate(c["owners"])}
    def high_risk(core, a, root, parsed):
        calls.append(["risk"])
        if isinstance(c["risk"], str):
            raise ValueError(c["risk"])
        return c["risk"]
    def review_options(assets, parsed):
        return {"max_rounds": 3, "round_counting": "patch", **c["options"], "_from": "view" if assets is view else "defaults"}
    def read(a, operation, attestation=None):
        if c["read"] is None:
            raise ValueError("adapter read failed")
        return c["read"]
    core_fakes = dict(
        _sibling_module=lambda name: siblings.get(name) or real_sibling(name), _asset_view=lambda raw: view,
        _project_options=project_options, _git=lambda root, *argv, timeout=None: tuple(c["worktree"]),
        _log_repo=lambda a, aliases, root=None: c["log_repo"], _review_commit=lambda root, rev: None,
        _legacy_item_refs=legacy_item_refs, _review_options=review_options, _read_json=reader(c["files"]),
        _landing_forge_call=read,
    )
    return core_fakes, dict(checkout_identity=checkout_identity, ref_rows=ref_rows), high_risk

def policy_op(argv, extra, c):
    ns = parse(argv, extra)
    if ns is None:
        return ["argv-error"]
    a, replay, gate, calls, out = argparse.Namespace(**vars(ns)), argparse.Namespace(**vars(ns)), Gate(), [], io.StringIO()
    receipt = core._uses_landing_forge(ns)
    infer = not receipt and core._opt_str(ns, "base") is None and c["infer"]
    if infer:
        a.base, a.head = c["infer"]
    for name, value in c["a"].items():
        setattr(a, name, value)
    item = core.ForgeItem(c["item"]["repo"], c["item"]["itemId"]) if receipt else None
    prepared = core.LandingPreflight(item, c["state"], {}, None) if receipt else None
    raw, view = c["raw"], dict(c["view"])
    loaded = {"parsed": c["parsed"], "invalid": c["invalid"], "identity": c["identity"]}
    preflight = argparse.Namespace(gate=gate, item=item, loaded=loaded, prepared=prepared, replay=replay,
                                   raw_assets=raw, repo_dir="/b5-oracle/repo", assets_path="/b5-oracle/assets.yaml",
                                   receipt_mode=receipt, local_tip=c["tip"] if infer else None)
    core_fakes, identity_fakes, high_risk = fakes(c, calls, view)
    with patched(orch, **core_fakes), patched(identity, **identity_fakes), patched(policy, _landing_high_risk=high_risk), \
            contextlib.redirect_stdout(out):
        result = policy._landing_policy_body(core, a, preflight)
    tail = [out.getvalue().splitlines(), vars(a).get("_landing_recovery"), calls]
    if isinstance(result, int):
        return ["ns", plain(ns), ["stop", result, gate.calls, *tail]]
    fields = {
        "signal": result.signal, "attestation": result.attestation, "adapter": result.adapter_attestation,
        "ref": result.ref, "now": stamp(result.now), "aliases": result.aliases, "repo": result.repo,
        "fixed": result.fixed_repo, "names": sorted(result.names), "trusted": sorted(result.trusted_names),
        "legacy": result.legacy_item, "raw": result.approval_assets is raw, "options": result.options,
        "required": bool(result.required), "queue": result.queue,
        "gate": [stamp(gate.repo), stamp(gate.now), dict(gate.grants)],
    }
    return ["ns", plain(ns), ["policy", fields, *tail]]

def names_op(text, aliases):
    view = {"preferences": {"ledger": {"repo_aliases": aliases}}}
    closed = core._repo_aliases(view)
    item = core.ForgeItem.parse(text)
    return [core._repo_key(text), closed, core._alias_repo(text, closed),
            bool(core._typed_process_field("Repo-name", text)), None if item is None else list(item.policy_key)]

OPS = {"policy": policy_op, "names": names_op}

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

/** JSON with sorted keys, so dict order does not matter. */
export function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canon(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function toYaml(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(toYaml);
  if (typeof value === "object" && value !== null)
    return new Map(Object.entries(value).map(([key, entry]) => [key, toYaml(entry)]));
  return value as YamlValue;
}

export type Bundle = { resolved: string | null; conflict: boolean } | null;
/** One policy cell: the inputs `_landing_inputs` hands over and every fake read's answer. */
export type Cell = {
  item: { repo: string; itemId: string };
  state: ForgeRange;
  infer: readonly [string | null, string | null] | null;
  tip: string | null;
  a: Record<string, Json>;
  raw: JsonObject;
  view: JsonObject;
  parsed: JsonObject;
  invalid: boolean;
  identity: JsonObject;
  admission: string | null;
  bundle: Bundle;
  project: JsonObject | "<error>";
  worktree: readonly [number, string];
  log_repo: string | null;
  checkout: readonly [readonly string[], readonly string[]];
  rows: readonly string[] | string;
  owners: readonly string[] | null;
  risk: boolean | string;
  options: JsonObject;
  detection: boolean | null;
  read: ForgeRange | null;
  files: Record<string, Json>;
};

const UNSET = "<unset>";
const QUERY = "query($owner: String!) { repository }";

function adapterFor(c: Cell, calls: unknown[]): LandingAdapter {
  return {
    read: () => {
      if (c.read === null) throw new LandingError("adapter read failed");
      return c.read;
    },
    queue: (item, branch) => {
      calls.push(["queue", item.repo, branch]);
      return c.detection;
    },
    queueRecovery: (item, branch) => {
      const [host = "", owner = "", name = ""] = item.repo.split("/");
      const fields = [`query=${QUERY}`, `owner=${owner}`, `name=${name}`, `branch=${branch}`];
      const argv = [
        "gh",
        "api",
        "--hostname",
        host,
        "graphql",
        ...fields.flatMap((f) => ["-f", f]),
      ];
      return argv.map(shellQuote).join(" ");
    },
  };
}

function factsFor(c: Cell, ns: LandArgs, calls: unknown[]): PolicyFacts {
  return {
    router: {
      admissionHold: (repo) => {
        calls.push(["admission", repo]);
        return c.admission;
      },
      bundle: () =>
        c.bundle === null
          ? null
          : { resolvedProject: c.bundle.resolved, labelConflict: c.bundle.conflict },
    },
    now: () => ({ ms: Date.parse(String(ns["now"])), offsetMinutes: 0 }),
    checkoutRef: (ref) => cleanRef(ref) ?? "item",
    projectRepoName: () => {
      if (c.project === "<error>") return null;
      const name = c.project["Repo-name"];
      return typeof name === "string" ? name : null;
    },
    isWorkTree: () => c.worktree[0] === 0 && c.worktree[1].trim() === "true",
    logRepo: () => c.log_repo,
    checkoutIdentity: (baseTip) => {
      calls.push(["checkout", baseTip]);
      return { names: c.checkout[0], inferred: c.checkout[1] };
    },
    ledgerRepos: (ref, strict) => {
      calls.push(["rows", ref, strict]);
      return typeof c.rows === "string" ? null : c.rows;
    },
    reviewOptions: (defaults) => ({
      max_rounds: 3,
      round_counting: "patch",
      ...c.options,
      _from: defaults ? "defaults" : "view",
    }),
    legacyItemRefs: (value) => {
      if (!(value instanceof Map) || c.owners === null) return null;
      return c.owners.map((key) => {
        const row = value.get(key) as YamlMap;
        const item = parseForgeItem(key) ?? { repo: "", itemId: "" };
        return { item, row: { repo: row.get("repo") as string, ref: row.get("ref") as string } };
      });
    },
    highRisk: () => {
      calls.push(["risk"]);
      if (typeof c.risk === "string") throw new LandingError(c.risk);
      return c.risk;
    },
  };
}

const gateOf = (held: LandingStop) =>
  held.gate === undefined ? [UNSET, UNSET, {}] : [held.gate.repo, held.gate.now, held.gate.grants];

function policyOutcome(ns: LandArgs, c: Cell): unknown {
  const receipt = usesLandingForge(ns);
  const infer = !receipt && typeof ns["base"] !== "string" && c.infer !== null;
  const a: Record<string, unknown> = { ...ns };
  if (infer) [a["base"], a["head"]] = c.infer ?? [];
  Object.assign(a, c.a);
  const calls: unknown[] = [];
  const lines: string[] = [];
  const raw = toYaml(c.raw) as YamlMap;
  const result = landingPolicy({
    a,
    replay: ns,
    assets: toYaml(c.view) as YamlMap,
    rawAssets: raw,
    policy: c.parsed,
    prepared: receipt ? { item: c.item, state: c.state } : null,
    adapter: adapterFor(c, calls),
    readJson: (path) => {
      if (!(path in c.files)) throw new PyOSError(path);
      return c.files[path];
    },
    emit: (line) => lines.push(line),
    receiptMode: receipt,
    localTip: infer ? c.tip : null,
    loaded: { invalid: c.invalid, identity: c.identity },
    facts: factsFor(c, ns, calls),
  });
  if ("rc" in result) {
    const gate = gateOf(result);
    const holds =
      result.lastReason === null
        ? []
        : [[result.lastReason, result.action, result.recorded !== null, ...gate]];
    if (result.lastReason === null && result.action !== null)
      lines.push(`action: ${result.action}`);
    return ["stop", result.rc, holds, lines, result.recovery ?? null, calls];
  }
  const fields = {
    signal: result.signal,
    attestation: result.attestation,
    adapter: result.adapterAttestation,
    ref: result.ref,
    now: result.now.ms,
    aliases: Object.fromEntries(result.aliases),
    repo: result.repo,
    fixed: result.fixedRepo,
    names: [...result.names].sort(),
    trusted: [...result.trustedNames].sort(),
    legacy: result.legacyItem,
    raw: result.approvalAssets === raw,
    options: result.options,
    required: result.required,
    queue: result.queue,
    gate: [result.gate.repo, result.gate.now, result.gate.grants],
  };
  return ["policy", fields, lines, null, calls];
}

export type Op = readonly [string, ...unknown[]];

function namesOutcome(text: string, aliases: unknown): unknown {
  const closed = repoAliases(
    toYaml({ preferences: { ledger: { repo_aliases: aliases } } }) as YamlMap,
  );
  const item = parseForgeItem(text);
  const key = item === undefined ? null : policyKey(item);
  const split =
    key === null ? null : [key.slice(0, key.lastIndexOf("#")), key.slice(key.lastIndexOf("#") + 1)];
  return [
    repoKey(text),
    Object.fromEntries(closed),
    aliasRepo(text, closed),
    validRepoName(text),
    split,
  ];
}

export function local(op: Op, want: unknown): unknown {
  try {
    if (Array.isArray(want) && want[0] === "crash") return ["crash"];
    if (op[0] === "names") return ["ok", namesOutcome(op[1] as string, op[2])];
    const answer = (want as unknown[])[1] as unknown[];
    if (answer[0] !== "ns") return ["ok", answer];
    const ns = answer[1] as LandArgs;
    return ["ok", ["ns", ns, policyOutcome(ns, op[3] as Cell)]];
  } catch (error) {
    if (error instanceof Defer) return ["defer"];
    throw error;
  }
}
