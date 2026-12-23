// The F12/F13 oracle and its seeded operations: one python3 runs each `--status` read
// (`queue_status`) and each merged GitHub receipt reconcile (`reconcile_merged_github_receipt`) in
// its own directory (its cwd and HOME) with the real CLI parser, receipts, markers and attempts,
// and scripted fakes for what #617 ports elsewhere: the forge call, `_default_repo_dir`,
// `_checkout_has_forge_repo`, `landing_advice`, the target lock and the gate. Every fake call is
// recorded, so the TypeScript side, given the same script, must make the same calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { b64, generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";
import type { Prepare } from "./queue-receipt-harness.process.test.ts";

/** One scripted reply: a value, an exception by Python class name and text, or (the lock only) a
 * change to the receipt or the marker as the lock is taken. */
export type Step = {
  readonly return?: unknown;
  readonly raise?: readonly [string, string];
  readonly change?: "receipt" | "marker";
  /** The TypeScript port defers where Python's own function answers: a port production defers. */
  readonly defer?: true;
};
export type Fake = "forge" | "has" | "advice" | "lock";
export type Script = Readonly<Partial<Record<Fake, readonly Step[]>>>;

/** One review ledger row the TypeScript closing reads (D5 has no Python side). */
export type Row = Readonly<Record<string, unknown>>;

export type StatusOp = Prepare & {
  readonly kind: "status" | "reconcile";
  readonly argv: readonly string[];
  readonly script: Script;
  /** D5: the review rows, or null for a ledger that cannot be read. */
  readonly rows: readonly Row[] | null;
};

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const oracle = String.raw`
import base64, contextlib, io, json, os, sys
sys.path.insert(0, os.path.abspath("skills/agent-orchestration/scripts"))
import orch
core = orch._review_outcome.args[0]
parser = orch._sibling_module("orch_cli").build_parser(core)
qr = orch._sibling_module("orch_landing_queue_receipt")
worktrees = orch._sibling_module("orch_worktrees")
router = orch._sibling_module("orch_identity_shadow_router")
req = json.load(sys.stdin)
RAISE = {"ValueError": ValueError, "OSError": OSError, "KeyError": KeyError}
STATE = {"calls": [], "script": {}, "gate": None, "ns": None}

def kind(exc):
    for cls in (OSError, KeyError, TypeError, AttributeError, ValueError):
        if isinstance(exc, cls):
            return cls.__name__
    return type(exc).__name__

def record(*entry):
    STATE["calls"].append(list(entry))

def step(name):
    steps = STATE["script"].get(name)
    return steps.pop(0) if steps else {}

def fail(entry):
    if "raise" in entry:
        name, message = entry["raise"]
        raise RAISE[name](message)

def forge(a, operation, current=None, **kw):
    entry = step("forge")
    record("forge", operation, a.adapter, a.target, current)
    fail(entry)
    return entry.get("return")

def has(root, repo):
    record("has", root, repo)
    return step("has").get("return", True)

def repo_dir(directory=None):
    record("repo", directory)
    return "co"

def advice(_core, a, head):
    record("advice", head)
    return step("advice").get("return", "")

@contextlib.contextmanager
def lock(path, *args, blocking=True):
    record("lock", path)
    change = step("lock").get("change")
    if change == "receipt":
        with open(os.path.expanduser(STATE["ns"].receipt), "w") as fh:
            fh.write('{"changed": true}')
    elif change == "marker":
        try:
            os.remove(qr._github_marker_path(core, STATE["ns"], STATE["saved"]))
        except Exception:
            pass
    try:
        yield None if blocking else True
    finally:
        record("unlock", path)

class Gate:
    def hold(self, reason, action=None, *, record=True):
        STATE["gate"] = ["hold", reason, record]
        if action is not None:
            core._action(action)
        return 3

    def passed(self):
        STATE["gate"] = ["passed"]

core._landing_forge_call = forge
core._checkout_has_forge_repo = has
core._default_repo_dir = repo_dir
core._sqlite_lock = lock
worktrees.landing_advice = advice
router.observe_landing_execution = lambda *args, **kw: None

def place(path, what):
    if what == "dir":
        os.makedirs(path, exist_ok=True)
    else:
        with open(path, "wb") as fh:
            fh.write(base64.b64decode(what))

def prepare(ns, op):
    """Places the files, then the marker and attempt of the receipt's range; returns the receipt."""
    for path in op["dirs"]:
        os.makedirs(path, exist_ok=True)
    for target, path in op["links"]:
        os.symlink(target, path)
    for path, data in op["files"]:
        place(path, data)
    try:
        saved = core._read_json(os.path.expanduser(ns.receipt))
    except Exception:
        saved = None
    for key, where in (("marker", lambda: qr._github_marker_path(core, ns, saved)),
                       ("attempt", lambda: qr._attempt_path(ns, dict(saved, base=saved["base_tip"])))):
        if op[key] is not None:
            try:
                place(where(), op[key])
            except Exception:
                pass
    for path, mode in op["modes"]:
        os.chmod(path, mode)
    return saved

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
    saved = prepare(ns, op)
    STATE.update(calls=[], gate=None, ns=ns, saved=saved,
                 script={k: list(v) for k, v in op["script"].items()})
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            if op["kind"] == "status":
                result = ["rc", qr.queue_status(core, ns)]
            else:
                rc = qr.reconcile_merged_github_receipt(core, ns, "co", Gate())
                result = ["none"] if rc is None else ["rc", rc]
    except Exception as exc:
        result = ["raise", kind(exc), str(exc)]
    return [plain, result, out.getvalue(), STATE["calls"], STATE["gate"]]

print(json.dumps([run(index, op) for index, op in enumerate(req["ops"])]))
`;

/** Python's `[namespace, outcome, stdout, calls, gate]` (or `["argv-error"]`) per op, as JSON. */
export function python(ops: readonly StatusOp[], dir: string): string {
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

export const SHA = { a: "a".repeat(40), b: "b".repeat(40), c: "c".repeat(40), d: "d".repeat(40) };
const json = (value: unknown): string => JSON.stringify(value);
const RISKS = ["low", "medium", "high"];
const RECEIPTS = ["receipt.json", "sub/receipt.json", "~/r.json", "ro/r.json", "missing/r.json"];

/** The receipt file a `--receipt` names under the op's directory, or null for none. */
const receiptFile = (receipt: string): string | null =>
  receipt.startsWith("missing/")
    ? null
    : receipt === "ro/r.json"
      ? "sub/receipt.json"
      : receipt.replace("~/", "");

const CORRUPT: readonly (readonly [string, unknown])[] = [
  ["version", 2],
  ["version", true],
  ["version", "1"],
  ["risk", "nope"],
  ["target", "github.com/o/r#13"],
  ["repo", "gitlab.com/x/y"],
  ["queue", 1],
  ["decision", "merged"],
  ["base_ref", 3],
  ["base_ref", " \t"],
  ["head", "A".repeat(40)],
  ["base_tip", "short"],
  ["base", null],
  ["ref", "PR-12"],
  ["linked_issues", "github.com/o/r#5"],
];

/** A queue receipt's JSON text for `ref` under `risk`, unless `clean` now and then with one field
 * wrong. */
function receiptText(gen: Gen, ref: string, risk: string, decision: string, clean = false): string {
  const value: Record<string, unknown> = {
    version: 1,
    decision,
    queue: true,
    risk,
    target: ref,
    repo: ref.slice(0, ref.indexOf("#")),
    ref,
    base_ref: clean ? "main" : gen.pick(["main", "release/1.0"]),
    head: SHA.a,
    base_tip: SHA.c,
    base: SHA.b,
    linked_issues: gen.pick([[], ["github.com/o/r#5"], ["gitlab.com/g/p#9", 4]]),
    policy: { Land: "make land" },
  };
  if (clean) return json(value);
  const wrong = gen.maybe(0.25, () => gen.pick(CORRUPT));
  if (wrong !== undefined) value[wrong[0]] = wrong[1];
  if (gen.next() < 0.03) delete value[gen.pick(["head", "base_tip", "base_ref", "risk"])];
  const text = json(value);
  return gen.next() < 0.03 ? text.replace('"version":1', '"version":1.0') : text;
}

/** The receipt bytes (or a directory) a `--receipt` reads, now and then unreadable. */
function receiptFiles(gen: Gen, receipt: string, text: string, clean = false): Prepare["files"] {
  const file = receiptFile(receipt);
  if (file === null) return [];
  const content = clean
    ? text
    : gen.pick([text, text, text, text, text, text, text, "[]", "{", "dir"]);
  return [[file, content === "dir" ? "dir" : b64(content)]];
}

function setup(
  gen: Gen,
  files: Prepare["files"],
  markerText: string | null,
  attempt: string | null,
  locked = false,
) {
  const modes: [string, number][] = [["ro", 0o500]];
  if (locked) modes.push(["sub", 0o500]);
  if (gen.next() < 0.06) modes.push(["led", 0o500]);
  const links: [string, string][] = [["../sub/receipt.json", "ro/r.json"]];
  return { dirs: ["sub", "led", "ro", "co"], files, links, marker: markerText, attempt, modes };
}

const STATUS: readonly Step[] = [
  { return: { status: "pending" } },
  { return: { status: "pending", head: SHA.b } },
  { return: { status: "pending", base_ref: "other" } },
  { return: { status: "pending", checks_error: "HTTP 403" } },
  { return: { status: "merged", sha: SHA.d, checks_error: "oops" } },
  { return: { status: "not admitted", checks_error: "HTTP 403", pending_checks: [1] } },
  { return: { status: "merged", sha: SHA.d } },
  { return: { status: "merged", sha: SHA.d } },
  { return: { status: "merged", sha: "short" } },
  { return: { status: "merged" } },
  { return: { status: "not admitted" } },
  { return: { status: "not admitted", reason: "\u001b[31mblocked\u001b[0m by\tpolicy\u0007" } },
  { return: { status: "not admitted", pending_checks: ["ci", "lint"] } },
  { return: { status: "not admitted", pending_checks: "ab", reason: "r" } },
  { return: { status: "not admitted", pending_checks: [] } },
  {
    return: { status: "not admitted", checks_error: "HTTP 403", checks_guidance: "fix the token" },
  },
  { return: { status: "not admitted", checks_error: "HTTP 403" } },
  { return: { status: "not admitted", checks_error: ["e"], checks_guidance: 0 } },
  { return: { status: "not admitted", range_changed: true } },
  { return: { status: "not admitted", range_changed: 1 } },
  { return: { status: "removed", reason: "  gone\tnow \u2003" } },
  { return: { status: "removed", reason: " " } },
  { return: { status: "removed", reason: "x".repeat(240) } },
  { return: { status: "weird" } },
  { return: null },
  { raise: ["ValueError", "status down"] },
  { raise: ["OSError", "io"] },
  { raise: ["KeyError", "k"] },
];

const MARKERS = [null, null, null, "pending", "pending", "admitted", "done", "{", "dir"];

/** A marker of the receipt's range in `state`, now and then of another range or operation. */
function marker(gen: Gen, ref: string, odds = 0.15, states = MARKERS): string | null {
  const state = gen.pick(states);
  if (state === null || state === "dir") return state;
  if (state === "{") return b64(state);
  const value = { state, target: ref, base_ref: "main", head: SHA.a, operation: "queue" };
  const wrong = gen.maybe(odds, () =>
    gen.pick<[string, string]>([
      ["operation", "merge"],
      ["head", SHA.b],
      ["target", "github.com/o/r#13"],
    ]),
  );
  return b64(json(wrong === undefined ? value : { ...value, [wrong[0]]: wrong[1] }));
}

function rows(gen: Gen, ref: string, least = 0): readonly Row[] | null {
  if (gen.next() < 0.05) return null;
  const row = (): Row => ({
    event: gen.pick(["review-round", "review-round", "land-check"]),
    repo: gen.pick(["o/r", "", "acme/repo"]),
    ref: gen.pick([
      ref,
      "PR-12",
      "PR-3",
      `https://${ref.replace("#", "/pull/")}`,
      "PR-13",
      "caf\u00e9",
    ]),
    head: gen.pick([SHA.a, SHA.a, SHA.b]),
  });
  return Array.from({ length: least + Math.floor(gen.next() * 4) }, row);
}

function statusOp(gen: Gen): StatusOp {
  // One read in five takes the way to a merge, so D5 closes or notes often.
  const happy = gen.next() < 0.2;
  const odds = (p: number) => !happy && gen.next() < p;
  const ref = gen.pick([
    "github.com/o/r#12",
    "gitlab.com/g/p#3",
    ...(happy ? [] : ["github.com/o/r#x"]),
  ]);
  const adapter = happy
    ? "github"
    : gen.pick(["github", "github", "github", "/opt/adapter", "./adapter", "co/adapter"]);
  const [receipt, risk] = [happy ? "receipt.json" : gen.pick(RECEIPTS), gen.pick(RISKS)];
  const text = receiptText(gen, ref, risk, gen.pick(["land", "land", "queued"]), happy);
  const github = adapter === "github";
  const flags = [
    ...(odds(0.04) ? ["--operation=merge"] : []),
    ...(odds(0.03) ? ["--plan"] : []),
    ...(gen.next() < 0.3 ? ["--ledger=led/ledger.jsonl"] : []),
    ...(gen.next() < 0.3 ? [`--repo=${gen.pick([".", "./"])}`] : []),
    ...(gen.next() < 0.2 ? [`--head=${SHA.a}`] : []),
  ];
  return {
    kind: "status",
    argv: [
      "land-check",
      "--status",
      `--ref=${odds(0.05) ? "github.com/o/r#13" : ref}`,
      `--risk=${risk}`,
      `--adapter=${adapter}`,
      `--target=${odds(0.04) ? "PR-12" : ref}`,
      `--receipt=${receipt}`,
      ...flags,
    ],
    script: {
      has: [{ return: !odds(0.06) }],
      // A merged answer with unreadable checks prints a note before the advice (#1646 F1).
      forge: [
        happy
          ? {
              return: {
                status: "merged",
                sha: SHA.d,
                ...(gen.next() < 0.3 ? { checks_error: "oops" } : {}),
              },
            }
          : gen.pick(STATUS),
      ],
      // The advice plan is read before every status call (B5f), so its Defer is rarer.
      advice: [
        gen.next() < 0.02
          ? { return: "", defer: true }
          : { return: gen.pick(["", "", "; then retire the worktree"]) },
      ],
    },
    rows: rows(gen, ref, happy ? 1 : 0),
    ...setup(
      gen,
      receiptFiles(gen, receipt, text, happy),
      github && !happy ? marker(gen, ref) : null,
      github ? null : gen.pick([null, null, b64("queue\n"), "dir"]),
    ),
  };
}

const MERGED: readonly Step[] = [
  { return: { status: "merged", sha: SHA.d } },
  { return: { status: "merged", sha: SHA.d } },
  { return: { status: "merged", sha: SHA.d } },
  { return: { status: "merged", sha: "D".repeat(40) } },
  { return: { status: "merged" } },
  { return: { status: "pending", sha: SHA.d } },
  { return: null },
  { raise: ["ValueError", "status down"] },
  { raise: ["OSError", "io"] },
];

function reconcileOp(gen: Gen): StatusOp {
  // One reconcile in three takes the way to a merged receipt, so F13 saves and D5 closes often.
  const happy = gen.next() < 0.35;
  const odds = (p: number) => !happy && gen.next() < p;
  const target = gen.pick([
    "github.com/o/r#12",
    "github.com/O/R#12",
    ...(happy ? [] : ["gitlab.com/g/p#3", "github.com/o/r#x"]),
  ]);
  const ref = target.startsWith("github.com/O/R") ? "github.com/o/r#12" : target;
  // A happy receipt in a read-only directory cannot take the merge (`receipt-unwritable`).
  const locked = happy && gen.next() < 0.15;
  const ours = locked ? "sub/receipt.json" : "receipt.json";
  const [receipt, risk] = [happy ? ours : gen.pick(RECEIPTS), gen.pick(RISKS)];
  const text = receiptText(gen, ref, risk, odds(0.1) ? "queued" : "land", happy);
  const labels = [target, ref, "PR-12", "https://github.com/o/r/pull/12"];
  const label = gen.pick(happy ? labels : [...labels, "PR-13", " PR-12 "]);
  const flags = [
    ...(gen.next() < 0.3 ? ["--ledger=led/ledger.jsonl"] : []),
    ...(odds(0.25) ? [`--head=${gen.pick([SHA.a, SHA.b, "A".repeat(40)])}`] : []),
    ...(odds(0.2) ? [`--base=${gen.pick([SHA.b, SHA.c])}`] : []),
    ...(odds(0.04) ? ["--now=2026-12-23T00:00:00Z"] : []),
  ];
  const lock = gen.pick<Step>([{}, {}, {}, {}, {}, { change: "receipt" }, { change: "marker" }]);
  return {
    kind: "reconcile",
    argv: [
      "land-check",
      `--operation=${odds(0.05) ? "queue" : "merge"}`,
      `--ref=${label}`,
      `--risk=${risk}`,
      `--adapter=${odds(0.06) ? "/opt/adapter" : "github"}`,
      `--target=${target}`,
      `--receipt=${receipt}`,
      ...flags,
    ],
    script: {
      has: [{ return: !odds(0.05) }],
      lock: [happy ? {} : lock],
      forge: [
        happy
          ? {
              return: { status: "merged", sha: SHA.d },
              ...(gen.next() < 0.04 ? { defer: true } : {}),
            }
          : gen.pick(MERGED),
      ],
    },
    rows: rows(gen, ref, happy ? 1 : 0),
    ...setup(
      gen,
      receiptFiles(gen, receipt, text, happy),
      happy ? marker(gen, ref, 0, ["pending", "admitted"]) : marker(gen, ref, 0.1),
      null,
      locked,
    ),
  };
}

/** `count` operations from `seed`: three `--status` reads to two reconciles. */
export function operations(seed: number, count: number): StatusOp[] {
  const gen = generator(seed);
  const builders = [statusOp, statusOp, statusOp, reconcileOp, reconcileOp];
  return Array.from({ length: count }, () => gen.pick(builders)(gen));
}
