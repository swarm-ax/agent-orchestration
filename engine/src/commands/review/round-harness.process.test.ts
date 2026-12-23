// Shared harness for the review-round differential (B4f4b): the Python oracle around the real
// review_round_cmd with the recorded turn, the report, the target, the reviewed range, git, the
// identity router, the options readers and the fix command stubbed to log their inputs, and the ports
// with the same stubs.
// The round's own rules, review_result, the report files and the verification hold are real; the
// gate it holds logs what it would record.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import { PyOSError, PyUnicodeError, PyValueError } from "../landing/forge/errors.ts";
import { AppendFailed } from "../ledger/store.ts";
import {
  MalformedRowError,
  PythonRaises,
  roundPolicy,
  runReviewRound,
  SkillVersionHold,
} from "./entry.ts";
import type { RecordedTurn, ReviewOptions, RoundPorts, Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { json, root } from "./turn-harness.process.test.ts";

export const temp = realpathSync(mkdtempSync(join(resolve(tmpdir()), "ao-review-round-")));
after(() => rmSync(temp, { recursive: true, force: true }));
mkdirSync(join(temp, "w"));
mkdirSync(join(temp, "dir.md"));
const REPORTS: Readonly<Record<string, string>> = {
  "clean.md": "VERDICT: clean\n",
  "blocking.md": "VERDICT: clean\nFINDINGS: security=1\n",
  "bad.md": "VERDICT: maybe\n",
  "missing.md": "VERDICT: findings\n",
  "advisory.md": "VERDICT: findings\nFINDINGS: security=1 important=2\nITEMS: F1\n",
  // A valid report the parser still advises on.
  "advised.md": "VERDICT: findings\nFINDINGS: security=1 important=1\n",
};
for (const [name, text] of Object.entries(REPORTS)) writeFileSync(join(temp, name), text);

const NOW = "2026-12-22T09:30:15+00:00";
export const body = String.raw`
import argparse, contextlib, io
parser = mod("orch_cli").build_parser(core)
yaml = mod("orch_assets_yaml")
FIXED = datetime.datetime(2026, 12, 22, 9, 30, 15, tzinfo=datetime.timezone.utc)
MISSING = object()

@contextlib.contextmanager
def patched(target, **fakes):
    saved = {name: vars(target).get(name, MISSING) for name in fakes}
    for name, fake in fakes.items():
        setattr(target, name, fake)
    try:
        yield
    finally:
        for name, value in saved.items():
            if value is MISSING:
                delattr(target, name)
            else:
                setattr(target, name, value)

def parse(argv):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            return vars(parser.parse_args(argv))
    except (SystemExit, Exception):  # argparse errors, and empty path options (_EmptyPathOption)
        return None

class Gate:
    def __init__(self, a, gate, ref, *, assets, repo, now):
        note("gate", None, gate, ref, repo, now.isoformat(timespec="seconds"))
        self.assets, self.repo, self.now, self.inputs = assets, repo, now, None

    # _Gate.hold with its record stubbed: what it records, then the action it prints.
    def hold(self, reason, action=None, *, followups=(), record=True, detail=None):
        note("hold", None, reason, list(followups), record, detail, self.inputs)
        if action is not None:
            core._action(action)
        return 3

RAISED = {
    "os": lambda t: OSError("disk"),
    "append": lambda t: OSError("disk"),
    "unicode": lambda t: UnicodeDecodeError("utf-8", b"\xff", 0, 1, "bad"),
    "value": lambda t: ValueError(t["message"]),
    "malformed": lambda t: ValueError(t["message"]),
    "invalid": lambda t: ValueError(t["message"]),
    "skill": lambda t: mod("orch_policy_version").SkillVersionHold(t["message"]),
    "type": lambda t: TypeError("boom"),
}

@contextlib.contextmanager
def stubbed(st):
    t = st["turn"]

    def compatibility(core_, root, gate=False, seen=None):
        note("compatibility", None, root, gate)
        if st["warning"]:
            print("warning: " + st["warning"])
        return st["compat"]

    def assets_at(path, **kwargs):
        note("assets", None, path)
        if st["assets_error"]:
            raise OSError("assets")
        return yaml.parse_assets_yaml(st["assets"]) or {}

    def review_target(core_, a_, root, assets):
        note("target", None, root)
        target = st["target"]
        if target is None:
            return None
        return types.SimpleNamespace(skill_hold=target["skill"], reviewable=target["reviewable"],
                                     policy=target["policy"], tip=target.get("tip"), error=None,
                                     range_error=None)

    def reviewed_range(core_, a_, repo_dir, result, counts):
        return note("reviewedRange", dict(st.get("range") or {}), repo_dir)

    def log_repo(a_, aliases, root):
        if a_ is None:
            return note("checkoutRepo", st["checkout_repo"], root)
        return note("logRepo", st["repo"], root)

    def project_options(root, strict_review=False):
        note("projectOptions", None, root, strict_review)
        if st["project_error"]:
            raise ValueError(st["project_error"])
        return {"name": "checkout"}

    def review_options(core_, assets, policy):
        note("reviewOptions", None, policy)
        return dict(st["options"][policy.get("name", "none")])

    def fix_command(a_, repo_dir, repo, ref, base=None, head=None, *, delta=None, rebase=None, resolves=(), amend=None):
        note("fixCommand", None, repo_dir, repo, ref, base, head, delta, rebase and list(rebase), list(resolves))
        return f"<fix#{len(calls) - 1}>"

    def record(core_, path, row, now, self_limit, aliases, repo_dir, *, rebase_from, merge_from, catalog, assets,
               options, command_args, retry):
        coordinates = command_args._coordinates
        note("record", None, path, row, now.isoformat(timespec="seconds"), self_limit, aliases, repo_dir,
             rebase_from, merge_from, options, bool(getattr(command_args, "adjudicate", None)),
             [coordinates.base, coordinates.head])
        for review, runs in t["retries"]:
            note("retried", None, retry(review, runs))
        if t["raise"]:
            raise RAISED[t["raise"]](t)
        row.update(t["mutate"])
        snapshot = t["snapshot"] and tuple(t["snapshot"])
        return (t["n"], {**row, **t["extra"]}, tuple(t["ci"]), (snapshot, t["total"], t["rung"]),
                t["written"], t["fix_round"])

    def finish(core_, a_, path, repo_dir, repo, ref, options, gate, self_limit, n, recorded, row, retry, ci,
               report, fix_round):
        snapshot, total, rung = report
        note("finish", None, path, repo_dir, repo, ref, options, self_limit, n, recorded, row, list(ci),
             [snapshot and list(snapshot), total, rung], fix_round,
             core._escalation_prefs(gate.assets)["findings"], gate.repo, gate.now.isoformat(timespec="seconds"),
             sorted(gate.assets))
        note("fixed", None, retry(recorded, (), fix=True))
        return st["rc"]

    def store(core_, a_, assets, aliases, repo, repo_dir, ref, written, ledger_path):
        if a_.from_report and written:
            note("store", None, repo_dir, ref)

    def identity(core_, a_, *rest):
        given = (a_.reviewer, a_.implementer, a_.report, a_.head if a_.base is None else None)
        return note("identity", ({}, None)) if given != (None,) * 4 else ({}, None)

    stubs = dict(
        _assets_at=assets_at, _log_repo=log_repo, _default_repo_dir=lambda: note("defaultRepoDir", "/default"),
        def_assets=lambda: "/assets.yaml", def_ledger=lambda ap: ap + ".jsonl",
        get_now=lambda iso=None: note("now", FIXED), _Gate=Gate, _project_options=project_options,
        _review_checkout_ref=lambda root, ref: note("checkoutRef", st["checkout_ref"] or ref, root, ref),
        _review_fix_command=fix_command,
    )
    reached = lambda name, value: lambda *args, **kwargs: note(name, value)
    admission = lambda core_, repo, path, reader: note("admission", st["admission"], repo, path, reader)
    with patched(core, **stubs), \
            patched(mod("orch_policy"), report_compatibility=compatibility), \
            patched(mod("orch_gate_target"), review=review_target), \
            patched(mod("orch_identity_shadow_router"), admission_hold=admission), \
            patched(mod("orch_review_inputs"), reviewed_range=reviewed_range), \
            patched(mod("orch_review_cap"), decide=reached("cap", 9)), \
            patched(mod("orch_review_land"), finish_and_land=reached("land", 5)), \
            patched(rounds, _load_selection=lambda core_, a_: note("selection", None) if a_.selection else None,
                    _pr_text_review=reached("textReview", 6), _inspect_review=reached("inspect", 8),
                    _review_identity=identity, _review_options=review_options, _record_review=record,
                    _finish_recording=finish, _store_imported_report=store):
        yield

def round_op(ns, st, home):
    os.environ["HOME"] = home
    del calls[:]
    out = io.StringIO()
    with stubbed(st), contextlib.redirect_stdout(out):
        rc = rounds.review_round_cmd(core, argparse.Namespace(**ns))
    return [rc, out.getvalue(), list(calls)]

def policy_op(ns, st):
    del calls[:]
    target = st["target"] and types.SimpleNamespace(reviewable=st["target"]["reviewable"],
                                                    policy=st["target"]["policy"])
    with stubbed(st):
        _, options = rounds._round_policy(core, argparse.Namespace(**ns), target, "/root", {}, "o-r", {})
    return [options, list(calls)]

def threshold_op(text):
    return core._escalation_prefs(yaml.parse_assets_yaml(text) or {})["findings"]

OPS = {"parse": parse, "round": round_op, "policy": policy_op, "threshold": threshold_op}
`;

export interface Turn {
  readonly n: number;
  readonly raise: string | null;
  readonly message: string;
  readonly mutate: Row;
  readonly extra: Row;
  readonly ci: readonly [string[], string[], string[]];
  readonly snapshot: readonly [Row[], Row, Row] | null;
  readonly total: number;
  readonly rung: string | null;
  readonly written: boolean;
  readonly fix_round: boolean;
  readonly retries: readonly (readonly [Row, readonly string[]])[];
}

export interface State {
  readonly warning: string | null;
  readonly compat: string | null;
  readonly assets: string;
  readonly assets_error: boolean;
  readonly target: {
    skill: string | null;
    reviewable: boolean;
    policy: Row;
    tip?: string | null;
  } | null;
  /** The fields `reviewed_range` returns for `--base`; none when absent. */
  readonly range?: Row | null;
  readonly repo: string | null;
  readonly checkout_repo: string | null;
  readonly admission: string | null;
  readonly project_error: string | null;
  readonly options: Readonly<Record<string, Row>>;
  readonly checkout_ref: string | null;
  readonly turn: Turn;
  readonly rc: number;
}

/** `os.path.isdir` from the repository root, where the oracle runs. */
const isDir = (path: string): boolean => {
  try {
    return (
      path !== "" &&
      (statSync(resolve(root, path), { throwIfNoEntry: false })?.isDirectory() ?? false)
    );
  } catch {
    return false;
  }
};

/** What a stubbed port raises, as the Python stub raises it. */
function raised(turn: Turn): RecordedTurn {
  const errors: Readonly<Record<string, Error>> = {
    os: new PyOSError("disk"),
    append: new AppendFailed("writing the row failed: disk"),
    unicode: new PyUnicodeError("bad"),
    value: new PyValueError(turn.message),
    malformed: new MalformedRowError(turn.message),
    skill: new SkillVersionHold(turn.message),
    type: new PythonRaises("boom"),
  };
  const error = errors[turn.raise ?? ""];
  if (error !== undefined) throw error;
  return { kind: "invalid", message: turn.message };
}

type Gate = { readonly repo: string; readonly now: string };

/** The ports, answering from `state` and logging each call as the Python stubs do. */
export function roundPorts(
  a: Row,
  s: State,
  home: string,
  out: string[],
  calls: unknown[][],
): RoundPorts<Gate> {
  const note = <T>(value: T, ...call: unknown[]): T => (calls.push(json(call)), value);
  const ports: RoundPorts<Gate> = {
    print: (line) => out.push(line),
    home,
    isDir,
    defaultRepoDir: () => note("/default", "defaultRepoDir"),
    compatibility: (path, print) => {
      note(undefined, "compatibility", path, true);
      if (s.warning !== null) print("warning: " + s.warning);
      return s.compat ?? undefined;
    },
    defaultAssets: () => "/assets.yaml",
    assets: (path) => {
      note(undefined, "assets", path);
      if (s.assets_error) throw new PyOSError("assets");
      const load = parseAssets(s.assets, path);
      return { map: load.ok ? load.assets : new Map(), text: s.assets };
    },
    target: (path) => {
      note(undefined, "target", path);
      const target = s.target;
      if (target === null) return undefined;
      return { ...target, skillHold: target.skill ?? undefined, tip: target.tip ?? undefined };
    },
    range: (repoDir) => note({ ...s.range }, "reviewedRange", repoDir),
    logRepo: (path) => note(s.repo ?? undefined, "logRepo", path),
    checkoutRepo: (path) => note(s.checkout_repo ?? undefined, "checkoutRepo", path),
    defaultLedger: (path) => path + ".jsonl",
    admissionHold: (repo, path) =>
      note(s.admission ?? undefined, "admission", repo, path, "review-round"),
    now: () => note(NOW, "now"),
    gate: (repo, now) => note({ repo, now }, "gate", "review-round", a.ref, repo, now),
    hold: (_gate, reason) => note(undefined, "hold", reason, [], true, null, null),
    projectOptions: (path, strict) => {
      note(undefined, "projectOptions", path, strict);
      if (s.project_error !== null) throw new PyValueError(s.project_error);
      return { name: "checkout" };
    },
    reviewOptions: (_assets, chosen) => {
      note(undefined, "reviewOptions", chosen);
      const name = typeof chosen.name === "string" ? chosen.name : "none";
      return { ...(s.options[name] as ReviewOptions & Row) };
    },
    checkoutRef: (path, ref) => note(s.checkout_ref ?? ref, "checkoutRef", path, ref),
    fixCommand: (spec) => {
      const { repoDir, repo, ref, base, head, delta, rebase, resolves } = spec;
      note(undefined, "fixCommand", repoDir, repo, ref, base, head, delta, rebase, resolves);
      return `<fix#${calls.length - 1}>`;
    },
    record: (input, context) => {
      const { path, record, now, selfLimit, options, adjudicate, coordinates } = input;
      const aliases = Object.fromEntries(input.aliases);
      const [rebase, merge] = [input.rebaseFrom ?? null, input.mergeFrom ?? null];
      const range = [coordinates.base ?? null, coordinates.head ?? null];
      const args = [path, record, now, selfLimit, aliases, context.repoDir, rebase, merge, options];
      note(undefined, "record", ...args, adjudicate, range);
      const turn = s.turn;
      for (const [review, runs] of turn.retries)
        note(undefined, "retried", context.retry(review, runs));
      if (turn.raise !== null) return raised(turn);
      const mutated = { ...record, ...turn.mutate };
      const [rounds, decision, final] = turn.snapshot ?? [];
      const snapshot = rounds && decision && final ? { rounds, decision, final } : undefined;
      const [lines, failed, fixes] = turn.ci;
      const row = { ...mutated, ...turn.extra };
      // The writer hands the row it is about to append to `writing`, as recordReview does.
      if (turn.written) input.writing?.(row);
      return {
        kind: "recorded",
        n: turn.n,
        row,
        record: mutated,
        ci: { lines, failed, fixes },
        report: { snapshot, total: turn.total, rung: turn.rung ?? undefined },
        written: turn.written,
        repeated: !turn.written,
        fixRound: turn.fix_round,
        earlier: [],
      };
    },
    finish: (input, gate, retries) => {
      const { snapshot, ci, path, root: dir, repo, ref, options, selfLimit, n } = input;
      const seen = snapshot && [snapshot.rounds, snapshot.decision, snapshot.final];
      const report = [seen ?? null, input.total, input.rung ?? null];
      const args = [path, dir, repo, ref, options, selfLimit, n, input.recorded, input.row];
      const tail = [[ci.lines, ci.failed, ci.fixes], report, input.fixRound, input.threshold];
      const keys = [...input.assets.keys()].sort();
      note(undefined, "finish", ...args, ...tail, gate.repo, gate.now, keys);
      note(undefined, "fixed", retries.fixRetry(input.recorded));
      return s.rc;
    },
  };
  return ports;
}

/** The stdout the lines make, one `print` each, compared whole. */
const printed = (lines: readonly string[]): string => lines.map((line) => line + "\n").join("");

/** The round's answer. A deferred round hands the whole command to Python, which prints it and reads
 * the arguments as given: one that printed or changed them never matches. */
export function round(ns: unknown, state: unknown, home: unknown): unknown {
  const [out, calls]: [string[], unknown[][]] = [[], []];
  const a = ns as Row;
  const given = JSON.stringify(a);
  try {
    const rc = runReviewRound(a, roundPorts(a, state as State, home as string, out, calls));
    return [rc, printed(out), calls];
  } catch (error) {
    if (error instanceof Defer && (out.length > 0 || JSON.stringify(a) !== given))
      throw new Error(`a deferred round printed ${JSON.stringify(out)} or changed its arguments`);
    throw error;
  }
}

export function policy(ns: unknown, state: unknown): unknown {
  const calls: unknown[][] = [];
  const s = state as State;
  const ports = roundPorts(ns as Row, s, "", [], calls);
  const assets = { map: new Map(), text: "" };
  const target = s.target === null ? undefined : { ...s.target, tip: s.target.tip ?? undefined };
  return [roundPolicy(ns as Row, target, "/root", "o-r", assets, ports), calls];
}

export const report = (name: string): string[] => ["--from-report", join(temp, name)];
