// Differential test against the Python oracle for the review-round command before the ledger (B4f3):
// `review_report_contract`, `_repeat_report_import`, `review_result`, and `_review_round` up to its
// ledger snapshot's admission hold. Python parses each argv with the real CLI parser and both sides
// decide on the namespace it returns. The target, `_log_repo`, the default checkout, the assets and
// the identity router are stubbed alike; `os.path.isdir` and the report files are real.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import fc from "fast-check";

import { PyOSError } from "../landing/forge/errors.ts";
import { preLedger, repeatReportImport, reviewReportContract, reviewResult } from "./entry.ts";
import type { PreLedgerHooks } from "./entry.ts";
import { A, B, C, compare, python, root, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const temp = realpathSync(mkdtempSync(join(resolve(tmpdir()), "ao-review-cli-")));
after(() => rmSync(temp, { recursive: true, force: true }));
mkdirSync(join(temp, "w"));
mkdirSync(join(temp, "dir.md"));
const REPORTS: Readonly<Record<string, string>> = {
  "clean.md": "VERDICT: clean\n",
  "nonblocking.md": "VERDICT: clean\nFINDINGS: follow-up=1\n",
  "findings.md":
    "VERDICT: findings\nFINDINGS: security=1 other=1\nITEMS: F1:security F2:other:ci\n",
  "blocking.md": "VERDICT: clean\nFINDINGS: security=1\n",
  "bad.md": "VERDICT: maybe\n",
  "missing.md": "VERDICT: findings\n",
  "advisory.md": "VERDICT: findings\nFINDINGS: security=1 important=2\n",
  "unexecuted.md": "VERDICT: clean\nUNEXECUTED: unit tests, lint\n",
};
for (const [name, text] of Object.entries(REPORTS)) writeFileSync(join(temp, name), text);

const body = String.raw`
import argparse, contextlib, io
parser = mod("orch_cli").build_parser(core)
report = mod("orch_review_report")
gate_target = mod("orch_gate_target")
router = mod("orch_identity_shadow_router")
MISSING = object()

class Reached(Exception):
    pass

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

def at_home(home):
    os.environ["HOME"] = home

def result(ns, home):
    at_home(home)
    items, out = [], io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            value, counts, unexecuted = report.review_result(core, argparse.Namespace(**ns), items)
    except ValueError as exc:
        example = list(getattr(exc, "example", ()))
        return ["invalid", isinstance(exc, report.ReportFormatError), str(exc), example, out.getvalue()]
    return ["result", value, counts, unexecuted, items, out.getvalue()]

def review_round(ns, state, home):
    at_home(home)
    del calls[:]
    def assets_at(path, **kwargs):
        note("readAssets", None)
        if state["assets"]:
            raise OSError("assets")
        return {}
    def round_target(core_, a, repo_dir, assets):
        note("skillHold", None, repo_dir)
        return None if state["skill"] == "none" else types.SimpleNamespace(skill_hold=state["skill"])
    def reached(*args):
        raise Reached()
    stubs = dict(
        _assets_at=assets_at,
        _log_repo=lambda a, aliases, root: note("logRepo", state["repo"], root),
        _default_repo_dir=lambda: note("defaultRepoDir", "/default"),
        get_now=reached,
    )
    admission = lambda core_, repo, path, reader: note("admission", state["admission"], repo, reader)
    out = io.StringIO()
    with patched(core, **stubs), patched(gate_target, round_target=round_target), \
            patched(router, admission_hold=admission), \
            patched(rounds, _pr_text_review=lambda core_, fields: "text-review"), \
            contextlib.redirect_stdout(out):
        try:
            rc = rounds._review_round(core, argparse.Namespace(**ns))
        except Reached:
            rc = "round"
    return [rc, out.getvalue(), list(calls)]

OPS = {
    "parse": parse,
    "contract": lambda: list(report.review_report_contract(core)),
    "repeat": lambda ns: report._repeat_report_import(core, argparse.Namespace(**ns)),
    "result": result,
    "round": review_round,
}
`;

type State = { assets: boolean; skill: string | null; repo: string | null; admission: unknown };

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

/** The stdout the lines make, one `print` each, compared whole (#1625 r1 F3). */
const printed = (lines: readonly string[]): string => lines.map((line) => line + "\n").join("");

function round(ns: unknown, state: unknown, home: unknown): unknown {
  const s = state as State;
  const calls: unknown[][] = [];
  const note = <T>(value: T, ...call: unknown[]): T => (calls.push(call), value);
  const hooks: PreLedgerHooks = {
    readAssets: () => {
      note(undefined, "readAssets");
      if (s.assets) throw new PyOSError("assets");
    },
    home: home as string,
    isDir,
    defaultRepoDir: () => note("/default", "defaultRepoDir"),
    skillHold: (repoDir) =>
      note(s.skill === "none" ? undefined : (s.skill ?? undefined), "skillHold", repoDir),
    logRepo: (repoDir) => note(s.repo ?? undefined, "logRepo", repoDir),
    admissionHold: (repo) =>
      note((s.admission ?? undefined) as string | undefined, "admission", repo, "review-round"),
  };
  const out = preLedger(ns as Record<string, unknown>, hooks);
  if (out.kind === "exit") return [out.rc, printed(out.lines), calls];
  assert.equal(out.repo, s.repo);
  assert.deepEqual(
    calls.find((call) => call[0] === "skillHold"),
    ["skillHold", out.repoDir],
  );
  return ["round", "", calls];
}

function result(ns: unknown, home: unknown): unknown {
  const out = reviewResult(ns as Record<string, unknown>, home as string);
  if (out.kind === "result")
    return ["result", out.result, out.counts, out.unexecuted, out.items, printed(out.advisories)];
  const example = out.example ?? [];
  return ["invalid", out.example !== undefined, out.message, example, printed(out.advisories)];
}

const LOCAL: Record<string, (...args: unknown[]) => unknown> = {
  contract: () => reviewReportContract(),
  repeat: (ns) => repeatReportImport(ns as Record<string, unknown>),
  result,
  round,
};

const URL = "https://github.com/o/r/pull/7";
const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** Mostly the first choice (no flag), sometimes one of the others. */
const seldom = (...choices: (readonly string[])[]): fc.Arbitrary<readonly string[]> =>
  fc.oneof(
    { weight: 30, arbitrary: fc.constant([]) },
    { weight: choices.length * 2, arbitrary: fc.constantFrom(...choices) },
  );
const report = (name: string) => [
  ["--from-report", join(temp, name)],
  ["--from-report", "~/" + name],
];
const REPORT_FLAGS = [...Object.keys(REPORTS), "absent.md", "dir.md"].flatMap(report);

const common = {
  harness: seldom(["--harness", "codex"]),
  ref: pick(["--ref", "PR-1"], ["--ref", URL], ["--ref", URL], ["--ref", "o/r#7"]),
  run: fc.oneof(
    { weight: 12, arbitrary: fc.constant(["--run-id", "r1"]) },
    {
      weight: 1,
      arbitrary: pick(["--run-id", "bad id"], ["--run-id", ""], [], ["--run-id", "r%31"]),
    },
  ),
  identity: seldom(["--selection", "sel"], ["--reviewer", "p:m@high"], ["--repo-name", "o-r"]),
  evidence: seldom(["--evidence", "ci", "--evidence", "a b"], ["--dirty"], ["--resolves", "r0"]),
  rest: seldom(
    ["--assets", "a.yaml"],
    ["--ledger", join(temp, "l.jsonl")],
    ["--now", "2026-12-22T00:00:00Z"],
  ),
};
const roundArgv = fc.record({
  ...common,
  self: seldom(["--self"], ["--self"]),
  land: seldom(["--land"], ["--land", "--adapter", "./a"]),
  inspection: fc.oneof(
    { weight: 80, arbitrary: fc.constant([]) },
    { weight: 6, arbitrary: pick(["--brief"], ["--cap"], ["--close-and-redesign"]) },
    { weight: 1, arbitrary: fc.constant(["--text-only"]) },
    {
      weight: 2,
      arbitrary: fc.constant(["--text-only", "--base", A, "--head", B, "--delta-from", C]),
    },
  ),
  receipt: seldom(
    ["--result", "clean"],
    ["--finding-class", "security"],
    ["--reviewer", "p:m@high"],
    ["--implementer", "m"],
    ["--report", "https://x/r"],
    ["--rebase-from", A],
    ["--merge-from", ""],
    ["--forge-state", "s.json"],
    ["--forge-state", ""],
    ["--adjudicate"],
    ["--base", A],
    ["--head", B],
    ["--delta-from", C],
    ["--from-report", "x.md"],
  ),
  repo: seldom(
    ["--repo-name", "o-r"],
    ["--repo", "o/r"],
    ["--repo-name", " .. "],
    ["--repo-name", ""],
    ["--repo-name", "a.b_c-d"],
  ),
  repoDir: seldom(
    ["--repo-dir", "~"],
    ["--repo-dir", "~/w"],
    ["--repo-dir", "~/missing"],
    ["--repo-dir", join(temp, "w")],
    ["--repo-dir", "engine"],
    ["--repo-dir", ""],
  ),
});
const resultArgv = fc.record({
  ...common,
  source: fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...REPORT_FLAGS) },
    {
      weight: 2,
      arbitrary: pick(
        [],
        ["--result", "findings", "--finding-class", "security=2"],
        ["--finding-class", "nope"],
        ["--finding-class", "hang=0"],
        ["--finding-class", "security", "--finding-class", "security=1_0"],
        ["--from-report", join(temp, "clean.md"), "--result", "clean"],
        ["--from-report", "~/findings.md", "--finding-class", "hang"],
      ),
    },
  ),
});
const stateArb = fc.record({
  assets: fc.oneof(
    { weight: 20, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  skill: fc.oneof(
    { weight: 20, arbitrary: fc.constant("none") },
    { weight: 3, arbitrary: pick(null, "", "skill 1.2 needs 1.3") },
  ),
  repo: fc.oneof(
    { weight: 20, arbitrary: fc.constant("o-r") },
    { weight: 2, arbitrary: pick(null, "") },
  ),
  admission: fc.oneof(
    { weight: 20, arbitrary: fc.constant(null) },
    { weight: 2, arbitrary: pick("", "held: identity; run orch.py correct-identity") },
  ),
});
const homeArb = fc.oneof(
  { weight: 10, arbitrary: fc.constant(temp) },
  { weight: 3, arbitrary: pick(temp + "/", "/", "") },
);

const flatten = (parts: Readonly<Record<string, readonly string[]>>, command: string) => {
  const { harness = [], ...rest } = parts;
  return [...harness, command, ...Object.values(rest).flat()];
};

/** The namespace argparse builds for each argv, or null where it refuses the argv. */
function parsed(argvs: readonly (readonly string[])[]): (Record<string, unknown> | null)[] {
  const answers = python(
    body,
    argvs.map((argv): Op => ["parse", argv]),
  );
  const namespaces = answers.map(
    (answer) => (answer as unknown[])[1] as Record<string, unknown> | null,
  );
  const kept = namespaces.filter((ns) => ns !== null).length;
  assert.ok(kept > argvs.length * 0.9, `${kept} of ${argvs.length} parsed`);
  return namespaces;
}

const IMPORT = ["review-round", "--ref", URL, "--run-id", "r1", "--from-report", "~/blocking.md"];
const DEFAULTS: State = { assets: false, skill: "none", repo: "o-r", admission: null };
// Spellings the samples reach rarely: every repeated flag at once, and paths only Python expands.
const EDGES = {
  results: [
    [[...IMPORT, "--evidence", "ci", "--evidence", "a b", "--dirty", "--selection", "sel"], temp],
    [["--harness", "codex", ...IMPORT, "--resolves", "r0", "--reviewer", "p:m@high"], temp + "/"],
    [
      [...IMPORT, "--repo-name", "o-r", "--base", A, "--head", B, "--now", "2026-12-22T00:00:00Z"],
      "/",
    ],
    [
      ["review-round", "--ref", "it's", "--run-id", "r1", "--from-report", join(temp, "a b.md")],
      temp,
    ],
  ],
  rounds: [
    [
      ["review-round", "--ref", URL, "--self", "--resolves", "r0", "--assets", "a.yaml"],
      DEFAULTS,
      temp,
    ],
    [
      ["review-round", "--ref", "PR-1", "--self", "--resolves", "r0", "--from-report", "x.md"],
      DEFAULTS,
      temp,
    ],
    [["review-round", "--ref", "PR-1", "--run-id", "r1", "--repo-name", " a.b\t"], DEFAULTS, temp],
    [["review-round", "--ref", "PR-1", "--run-id", "r1", "--repo-dir", "~root"], DEFAULTS, temp],
    [["review-round", "--ref", "PR-1", "--run-id", "r1", "--repo-name", "\u0151"], DEFAULTS, temp],
    // #1625 r1 F1: Python reaches the text review before the self-review rules.
    [
      ["review-round", "--ref", "PR-12", "--text-only", "--self", "--resolves", "r"],
      DEFAULTS,
      temp,
    ],
    // #1625 r1 F3: a printed value with a line break is one write in both, not two lines.
    [
      ["review-round", "--ref", "PR\n1", "--self", "--resolves", "r0", "--repo-dir", "/x\ny"],
      DEFAULTS,
      temp,
    ],
    [
      ["review-round", "--ref", "PR-1", "--run-id", "r1"],
      { ...DEFAULTS, admission: "held: identity\nsecond line" },
      temp,
    ],
  ],
} as const;

void test("the review-round checks before the ledger match the Python oracle", () => {
  const rounds = [
    ...EDGES.rounds,
    ...sample(fc.tuple(roundArgv, stateArb, homeArb), 1500, 617_51).map(
      ([argv, state, home]) => [flatten(argv, "review-round"), state, home] as const,
    ),
  ];
  const results = [
    ...EDGES.results,
    ...sample(fc.tuple(resultArgv, homeArb), 700, 617_52).map(
      ([argv, home]) => [flatten(argv, "review-round"), home] as const,
    ),
  ];
  const roundNs = parsed(rounds.map(([argv]) => argv));
  const resultNs = parsed(results.map(([argv]) => argv));
  const imports = resultNs.filter((ns) => ns !== null && ns.from_report !== null);
  const ops: Op[] = [
    ["contract"],
    ...roundNs.flatMap((ns, at): Op[] =>
      ns === null ? [] : [["round", ns, rounds[at]?.[1], rounds[at]?.[2]]],
    ),
    ...resultNs.flatMap((ns, at): Op[] => (ns === null ? [] : [["result", ns, results[at]?.[1]]])),
    ...imports.map((ns): Op => ["repeat", ns]),
  ];
  compare(ops, LOCAL, body, [
    "--land requires an independent review round",
    "held:adapter-required",
    "implementer pass r1 cannot record --resolves",
    '["round","",[["readAssets"],["defaultRepoDir"],["skillHold","/default"],["logRepo","/default"],["admission","o-r","review-round"]]]',
    `implementer pass (missing ID) cannot record --resolves; record the pass with orch.py review-round --ref ${URL} --self --assets a.yaml --run-id \\"$SELF_RUN_ID\\"`, // JSON-escaped
    "use --from-report for an independent review round",
    "record --self with a pass ID or record the independent review",
    "pass --run-id from the independent reviewer run",
    "pass --run-id from the self-review pass",
    "pass a canonical name with --repo-name",
    "pass a readable repository directory with --repo-dir",
    "hold review-round; skill 1.2 needs 1.3",
    "pass --repo-name with the canonical repository name",
    "action: held: identity",
    '"text-review"',
    '["crash","OSError"]',
    '"round","",[["readAssets"],["defaultRepoDir"],["skillHold","/default"]',
    `["skillHold","${temp}/w"]`,
    '["skillHold","/"]',
    "omit --resolves while blocking findings remain; then run orch.py review-round --ref " + URL,
    "use --from-report or --result and --finding-class",
    "pass --finding-class CLASS or CLASS=COUNT",
    "advisory: severity counts are not added to classes",
    '["result","clean",{"follow-up":1}',
    '["result",null,{"security":11}',
    '"unit tests"',
    "--evidence 'a b' --dirty --selection sel",
    "--dirty --run-id r1",
    "--harness codex review-round",
  ]);
});
