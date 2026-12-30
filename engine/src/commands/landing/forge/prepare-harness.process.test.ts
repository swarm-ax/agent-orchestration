// Seeded operations for the preparation differential: a range read of
// range-read-harness.process.test.ts (its argv and fake script), a scripted git world for its base
// and heads, the namespace fields the one-call flow sets (`_wait_checks_deadline`,
// `_approved_range`, `retry_removed`, `_observed_landing`), a supplied `--base`/`--head`, and the
// saved receipt a `--receipt` reads. Python runs its real `_prepare_landing` on them.
import { T0 } from "./base-world-harness.process.test.ts";
import type { Answer, WorldSpec } from "./base-world-harness.process.test.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";
import { RANGE_FAKES, rangeOp, SHA } from "./range-read-harness.process.test.ts";
import type { RangeOp } from "./range-read-harness.process.test.ts";

export type PrepareOp = {
  readonly kind: "prepare";
  readonly world: WorldSpec;
  readonly cache: boolean;
  readonly gitDeadline: null;
  readonly deadline: null;
  readonly timeout: null;
  readonly target: null;
  readonly adapter: null;
  readonly range: RangeOp;
  readonly set: Readonly<Record<string, unknown>>;
  readonly saved: Readonly<Record<string, unknown>> | null;
};

/** The review base the checkout's merge base gives. */
export const REVIEWED = "e".repeat(40);
const OTHER = "f".repeat(40);
const ORIGIN: Record<string, Answer> = {
  remote: { rc: 0, out: "origin\n" },
  "remote get-url -- origin": { rc: 0, out: "git@github.com:o/r.git\n" },
};

/** The checkout: some of the base and heads, fetches that bring a missing one or fail, and merge
 * bases that are unique, ambiguous or missing. */
function checkout(gen: Gen): WorldSpec {
  const commits = [SHA.a, SHA.b, SHA.c];
  const local = commits.filter(() => gen.next() < 0.75);
  const fetches = Object.fromEntries(
    commits.map((sha): [string, Answer] => [
      `origin ${sha}`,
      gen.next() < 0.7 ? { rc: 0, brings: [sha] } : { rc: 1, err: "fatal: no such commit\n" },
    ]),
  );
  const base = (): Answer =>
    gen.pick<Answer>([
      { rc: 0, out: `${REVIEWED}\n` },
      { rc: 0, out: `${REVIEWED}\n` },
      { rc: 0, out: `${REVIEWED}\n` },
      { rc: 0, out: `${REVIEWED}\n${OTHER}\n` },
      { rc: 1 },
    ]);
  const reads = {
    ...ORIGIN,
    [`merge-base --all ${SHA.c} ${SHA.a}`]: base(),
    [`merge-base --all ${SHA.c} ${SHA.b}`]: base(),
  };
  return { local, reads, fetches };
}

/** The read's range as `_effect_coordinates` gives it, sometimes with a field moved. */
function approved(gen: Gen, range: RangeOp): Record<string, unknown> {
  const read = (range.script.read?.[0]?.return ?? {}) as Record<string, unknown>;
  const fields: Record<string, unknown> = {
    ...read,
    merge_queue: null,
    linked_issues: read["linked_issues"] ?? null,
    draft: null,
  };
  if (gen.next() < 0.5) fields[gen.pick(["head", "draft", "base"])] = OTHER;
  return fields;
}

/** A receipt for the read's item, with every decision, issue list and base tip. */
function receipt(gen: Gen, range: RangeOp): Record<string, unknown> {
  const read = (range.script.read?.[0]?.return ?? {}) as Record<string, unknown>;
  const ref = typeof read["target"] === "string" ? read["target"] : "github.com/o/r#12";
  return {
    version: 1,
    decision: gen.pick(["land", "land", "land", "queued"]),
    linked_issues: gen.pick<unknown>([read["linked_issues"] ?? [], [], ["github.com/o/r#5"], null]),
    queue: gen.next() < 0.7,
    base_tip: gen.next() < 0.8 ? SHA.c : OTHER,
    base: REVIEWED,
    policy_blob_oid: gen.pick<unknown>([null, "0".repeat(64)]),
    repo: "github.com/o/r",
    target: ref,
    base_ref: "main",
    head: gen.next() < 0.9 ? SHA.a : SHA.b,
    ref,
    risk: gen.next() < 0.9 ? "high" : "low",
  };
}

function prepareOp(gen: Gen): PrepareOp {
  const read = rangeOp(gen);
  const supplied = gen.maybe(0.15, () => [
    `--${gen.pick(["base", "head"])}=${gen.pick([REVIEWED, REVIEWED.toUpperCase(), SHA.a, OTHER, "\u00e9"])}`,
  ]);
  const range = { ...read, argv: [...read.argv, ...(supplied ?? [])] };
  const set: Record<string, unknown> = {};
  if (gen.next() < 0.15) set["_wait_checks_deadline"] = T0 + gen.pick([-1, 0.25, 30.25]);
  if (gen.next() < 0.1)
    set["_approved_range"] =
      gen.next() < 0.2 ? gen.pick<unknown>([[], 7, "bad"]) : approved(gen, range);
  if (gen.next() < 0.1) set["retry_removed"] = gen.pick(["PR_kw", ""]);
  if (gen.next() < 0.3) set["_observed_landing"] = true;
  return {
    kind: "prepare",
    world: checkout(gen),
    cache: gen.next() < 0.2,
    gitDeadline: null,
    deadline: null,
    timeout: null,
    target: null,
    adapter: null,
    range,
    set,
    saved: range.argv.some((arg) => arg.startsWith("--receipt")) ? receipt(gen, range) : null,
  };
}

/** `count` operations from `seed`. */
export function prepareOperations(seed: number, count: number): PrepareOp[] {
  const gen = generator(seed);
  return Array.from({ length: count }, () => prepareOp(gen));
}

/** The Python call for base-world-harness's oracle: the real `_prepare_landing` from the parsed
 * argv, with the range read's fakes, the receipt as the op gives it, and the identity observation
 * recorded. It returns the namespace the range read starts from, the one-call flag, the outcome,
 * the namespace fields P10 sets and every fake call. */
export const PREPARE_CALLS = String.raw`
${RANGE_FAKES}
router = orch._sibling_module("orch_identity_shadow_router")

def observe(core_, a, repo_dir, item, current, base_, saved):
    STATE["calls"].append(["observe", repo_dir, item.ref, current.get("head"), base_, saved is not None])

router.observe_landing_preflight = observe
real_range = pre._read_landing_range
PLAIN = (str, bool, int, float, list, dict)

def entered(core_, a, repo_dir, one_call):
    STATE["entry"] = {k: v for k, v in vars(a).items() if v is None or isinstance(v, PLAIN)}
    return real_range(core_, a, repo_dir, one_call)

pre._read_landing_range = entered
pre._validate_adapter = lambda a, repo_dir: None
core._read_json = lambda path: json.loads(json.dumps(STATE["saved"]))
KEYS = ("_observed_range", "_auto_fetched_commits", "_queue_base_invariant", "_landing_recovery",
        "_landing_retry_command", "base", "head", "_linked_issues")

def after_of(ns):
    out = {}
    for key in KEYS:
        value = vars(ns).get(key, "unset")
        out[key] = sorted(value) if isinstance(value, (set, frozenset)) else (
            list(value) if isinstance(value, tuple) else value)
    return out

def prepare_call(op, item_):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            ns = parser.parse_args(op["range"]["argv"])
    except (SystemExit, Exception):
        return ["argv-error"]
    for key, value in op["set"].items():
        setattr(ns, key, value)
    script = {k: list(v) for k, v in op["range"]["script"].items()}
    STATE.update(calls=[], ns=ns, script=script, saved=op["saved"], entry=None)
    one_call = pre._one_call(ns)
    try:
        result = ["ok", pre._prepare_landing(core, ns, "repo").item.ref]
    except Exception as exc:
        result = ["raise", kind(exc), str(exc)]
    return [STATE["entry"], one_call, result, after_of(ns), STATE["calls"]]

EXTRA.update(prepare=prepare_call)
`;
