// #617 twin replay T3a: the report by form (command and subcommand). Real distinct calls, real
// calls in all and generated calls are counted apart and judged apart: a form passes with at least
// the minimum of distinct calls answered equal, none diverged and none deferred but wrote; a call
// deferred without writing, or equal on Python's turn, never counts toward it. Skipped calls are
// counted by form and reason. A command `orch.py` does not name is the form `other`. The report
// holds only counts and fixed words, names the engine that ran and how the copies ran, and says
// what the boxes leave out.
// A call Python does not repeat is neither compared nor failed, and the report says where it differs;
// the `--self-check` probes left out are counted.
import assert from "node:assert/strict";
import test from "node:test";

import type { Difference } from "./compare.ts";
import type { Row, Verdict } from "./replay.ts";
import { exitCode, formOf, report, tally } from "./summary.ts";

const row = (command: string, verdict: Verdict): Row => ({
  command,
  verdict,
  pinned: false,
  wrote: 0,
  reran: false,
  differences: [],
});
const KNOWN = new Set([
  "board",
  "classify",
  "item",
  "operator-turn",
  "plan-check",
  "policy",
  "tick",
]);
const real = (argv: string, count: number, verdict: Verdict) => ({
  argv: argv.split(" "),
  count,
  row: row(argv.split(" ")[0] ?? "", verdict),
});

void test("a form is its command and the subcommand the call records name", () => {
  assert.equal(formOf(["item", "ready", "p"], KNOWN), "item ready");
  assert.equal(formOf(["item", "p", "item-1"], KNOWN), "item");
  assert.equal(
    formOf(["operator-turn", "status", "--resource", "r"], KNOWN),
    "operator-turn status",
  );
  assert.equal(formOf(["board", "ready"], KNOWN), "board");
  assert.equal(formOf(["plan-check", "p.md"], KNOWN), "plan-check");
  for (const odd of [[], [""], ["/h/x"], ["Board"], ["secret-value"], ["x y"]])
    assert.equal(formOf(odd, KNOWN), "other", JSON.stringify(odd));
});

void test("real distinct, real total, skipped and generated calls are counted by form", () => {
  const forms = tally(
    {
      real: [
        real("classify --size 1", 3, "answered equal"),
        real("classify --size 2", 1, "deferred without writing"),
        real("item ready p", 2, "diverged"),
        real("item ready q", 1, "deferred but wrote"),
        real("board", 4, "no working folder"),
      ],
      generated: [
        { argv: ["tick", "p.threads.json"], count: 1, row: row("tick", "answered equal") },
      ],
      skipped: [
        { argv: ["board", "--mine"], count: 2, skip: "variable" },
        { argv: ["board"], count: 1, skip: "pattern" },
        { argv: [], count: 5, skip: "unparsed" },
      ],
    },
    KNOWN,
  );
  assert.deepEqual([...forms.keys()], ["board", "classify", "item ready", "other", "tick"]);
  const board = forms.get("board");
  assert.ok(board);
  assert.deepEqual(board.real, {
    distinct: 1,
    total: 4,
    verdicts: {
      "answered equal": 0,
      "deferred without writing": 0,
      "deferred but wrote": 0,
      diverged: 0,
      "no working folder": 1,
      "not reproducible": 0,
      "equal on Python's turn": 0,
    },
    unsteady: new Set(),
  });
  assert.deepEqual(board.skipped, { variable: 2, pattern: 1, unparsed: 0 });
  assert.equal(forms.get("classify")?.real.distinct, 2);
  assert.equal(forms.get("classify")?.real.total, 4);
  assert.equal(forms.get("tick")?.generated.distinct, 1);
  assert.equal(forms.get("tick")?.real.distinct, 0);
  assert.deepEqual(forms.get("other")?.skipped, { variable: 0, pattern: 0, unparsed: 5 });
});

void test("each source of a form is judged apart, and too few calls answered equal never pass", () => {
  const forms = tally(
    {
      real: [
        real("classify --size 1", 3, "answered equal"),
        real("classify --size 2", 1, "deferred without writing"),
        real("item ready p", 2, "answered equal"),
        real("item ready q", 1, "diverged"),
        real("item handoff p", 1, "deferred but wrote"),
        real("board", 4, "no working folder"),
      ],
      generated: [{ argv: ["classify"], count: 1, row: row("classify", "diverged") }],
      skipped: [{ argv: ["policy"], count: 1, skip: "variable" }],
    },
    KNOWN,
  );
  assert.deepEqual(report(forms, 2, "node", { unreadable: 3, probes: 0 }), [
    "twin replay: a form passes with at least 2 distinct calls answered equal, 0 diverged and 0 deferred but wrote; calls deferred without writing, not reproducible, without a working folder or equal on Python's turn never count toward it; real and generated calls are judged apart",
    "engine: node",
    "copies: made Python's again after each call",
    "unreadable transcripts: 3; sample not representative",
    "excluded calls: 0 of --self-check, the native binary's probe, not an orch.py call",
    "note: both sides run with AO_NO_DAEMON=1, in their own PID namespace, with only the paths the call names under /tmp and an empty runtime folder, so what needs the daemon or a live lock holder is not compared",
    "board: real 1 distinct of 4 calls (0 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 1 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls; native_observed=0.0% native_lower_bound=0.0% unresolved_var=0 pattern=0 unparsed=0 no_workdir=4 stratum_bias=none saved_s=0.0 remaining_defer_s=0.0; sample not representative",
    "classify: real 2 distinct of 4 calls (1 answered equal, 1 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 1 distinct; real too few calls, generated fail; native_observed=75.0% native_lower_bound=75.0% unresolved_var=0 pattern=0 unparsed=0 no_workdir=0 stratum_bias=none saved_s=0.0 remaining_defer_s=0.0; below native floor; sample not representative",
    "item handoff: real 1 distinct of 1 calls (0 answered equal, 0 deferred without writing, 1 deferred but wrote, 0 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real fail, generated too few calls; native_observed=0.0% native_lower_bound=0.0% unresolved_var=0 pattern=0 unparsed=0 no_workdir=0 stratum_bias=none saved_s=0.0 remaining_defer_s=0.0; below native floor; sample not representative",
    "item ready: real 2 distinct of 3 calls (1 answered equal, 0 deferred without writing, 0 deferred but wrote, 1 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real fail, generated too few calls; native_observed=66.7% native_lower_bound=66.7% unresolved_var=0 pattern=0 unparsed=0 no_workdir=0 stratum_bias=none saved_s=0.0 remaining_defer_s=0.0; below native floor; sample not representative",
    "policy: real 0 distinct of 0 calls (0 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 1 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls; native_observed=0.0% native_lower_bound=0.0% unresolved_var=1 pattern=0 unparsed=0 no_workdir=0 stratum_bias=none saved_s=0.0 remaining_defer_s=0.0; sample not representative",
    "real: 0 pass, 2 fail, 3 too few calls; generated: 0 pass, 1 fail, 4 too few calls",
  ]);
  assert.match(
    report(forms, 1, "node", { unreadable: 0, probes: 0 })[6] ?? "",
    /real too few calls/u,
    "no working folder is not compared",
  );
  const native = report(forms, 1, "native", { unreadable: 0, probes: 0 });
  assert.equal(native[1], "engine: native", "the report names its engine");
  assert.equal(
    report(forms, 1, "node", { unreadable: 0, probes: 0 }, true)[2],
    "copies: chained, so each engine reads what the other wrote: Python runs on the engine's copy on every other call and after each call the engine hands over",
  );
  assert.equal(exitCode(forms, 2), 1, "a form fails on its real calls");
  const policy = tally(
    {
      real: Array.from({ length: 10 }, (_, i) => real(`policy --size ${i}`, 2, "answered equal")),
      generated: [],
      skipped: [],
    },
    KNOWN,
  );
  assert.equal(exitCode(policy, 1), 0, "a form passes and none fails");
  assert.equal(exitCode(policy, 11), 1, "no form passes: too few calls");
  assert.equal(exitCode(new Map(), 1), 1, "no form passes: no calls");
  const generated = tally(
    {
      real: Array.from({ length: 10 }, (_, i) => real(`policy --size ${i}`, 2, "answered equal")),
      generated: [{ argv: ["policy"], count: 1, row: row("policy", "diverged") }],
      skipped: [],
    },
    KNOWN,
  );
  assert.equal(exitCode(generated, 1), 0, "generated calls never fail the real report");
  const other = (verdict: Verdict) =>
    tally({ real: [real("no-such", 1, verdict)], generated: [], skipped: [] }, KNOWN);
  assert.equal(exitCode(other("answered equal"), 1), 1, "other alone never passes");
  const only = (...verdicts: Verdict[]) =>
    tally(
      {
        real: verdicts.map((verdict, at) => real(`policy ${at}`, 1, verdict)),
        generated: [],
        skipped: [],
      },
      KNOWN,
    );
  assert.equal(exitCode(only("deferred without writing", "deferred without writing"), 1), 1);
  assert.equal(exitCode(only("answered equal", "deferred without writing"), 2), 1);
  assert.equal(exitCode(only("equal on Python's turn", "not reproducible"), 1), 1);
  assert.equal(
    exitCode(only("answered equal", "equal on Python's turn"), 2),
    1,
    "one answer of two",
  );
  assert.equal(exitCode(only("answered equal", "deferred without writing"), 1), 1);
  const both = new Map([...policy, ...other("diverged")]);
  assert.equal(exitCode(both, 1), 1, "other still fails the report");
});

void test("a call Python does not repeat is neither compared nor failed, and the report says where", () => {
  const unsteady = (argv: string, differences: Difference[]) => ({
    ...real(argv, 1, "not reproducible"),
    row: { ...row(argv.split(" ")[0] ?? "", "not reproducible"), differences },
  });
  const forms = tally(
    {
      real: [
        unsteady("operator-turn acquire --resource r", [
          { where: "stdout", line: 8 },
          { where: "tree", path: "config/t.json", what: "content", line: 1 },
        ]),
        unsteady("operator-turn acquire --resource s", [{ where: "stdout", line: 8 }]),
        real("policy", 1, "answered equal"),
      ],
      generated: [
        {
          argv: ["policy"],
          count: 1,
          row: { ...row("policy", "not reproducible"), differences: [{ where: "exit" }] },
        },
      ],
      skipped: [],
    },
    KNOWN,
  );
  const lines = report(forms, 1, "node", { unreadable: 0, probes: 2 });
  assert.equal(
    lines[4],
    "excluded calls: 2 of --self-check, the native binary's probe, not an orch.py call",
  );
  assert.deepEqual(lines.slice(6), [
    "operator-turn acquire: real 2 distinct of 2 calls (0 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder, 2 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls; native_observed=0.0% native_lower_bound=0.0% unresolved_var=0 pattern=0 unparsed=0 no_workdir=0 stratum_bias=none saved_s=0.0 remaining_defer_s=0.0; below native floor; sample not representative",
    "policy: real 1 distinct of 1 calls (1 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder, 0 not reproducible, 0 equal on Python's turn); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 1 distinct; real pass, generated too few calls; native_observed=100.0% native_lower_bound=100.0% unresolved_var=0 pattern=0 unparsed=0 no_workdir=0 stratum_bias=none saved_s=0.0 remaining_defer_s=0.0; sample not representative",
    "operator-turn acquire: 2 real not reproducible, where Python's two runs differ: stdout, tree",
    "policy: 1 generated not reproducible, where Python's two runs differ: exit",
    "real: 1 pass, 0 fail, 1 too few calls; generated: 0 pass, 0 fail, 2 too few calls",
  ]);
  assert.equal(exitCode(forms, 1), 1, "low-traffic sample is not representative");
});

void test("R-1 and R-2 representativeness rules reject biased samples and report metrics", () => {
  const timed = (argv: string, count: number, verdict: Verdict, pythonMs = 0, engineMs = 0) => ({
    argv: argv.split(" "),
    count,
    row: { ...row(argv.split(" ")[0] ?? "", verdict), pythonMs, engineMs },
  });
  // R-1 fail: unresolved_var / (runnable_eligible + unresolved_var) = 3/10 = 30% > 15% and lower bound 7/10 = 70% < 80%
  const r1Fail = tally(
    {
      real: [timed("policy", 7, "answered equal", 1000, 100)],
      generated: [],
      skipped: [{ argv: ["policy"], count: 3, skip: "variable" }],
    },
    KNOWN,
  );
  const r1Lines = report(r1Fail, 1, "node", { unreadable: 0, probes: 0 }).join("\n");
  assert.match(
    r1Lines,
    /native_observed=100\.0% native_lower_bound=70\.0% unresolved_var=3 pattern=0 unparsed=0 no_workdir=0/u,
  );
  assert.match(r1Lines, /sample not representative/u);
  assert.equal(exitCode(r1Fail, 1), 1, "R-1 failure exits non-zero");

  // R-1 pass via lower bound: 5/25 = 20% > 15% but lower bound 20/25 = 80% >= 80%
  const r1Pass = tally(
    {
      real: Array.from({ length: 10 }, (_, i) =>
        timed(`policy --size ${i}`, 2, "answered equal", 1000, 100),
      ),
      generated: [],
      skipped: [{ argv: ["policy"], count: 5, skip: "variable" }],
    },
    KNOWN,
  );
  assert.equal(exitCode(r1Pass, 1), 0, "R-1 passes when native_lower_bound >= 80%");

  // R-2 fail: --observed in 5/10 (50% >= 10%) of total_seen, but 0/5 (0% < 25%) of runnable_eligible
  const r2Fail = tally(
    {
      real: [
        timed("policy --plain", 5, "answered equal", 500, 50),
        timed("policy --observed", 5, "no working folder", 0, 0),
      ],
      generated: [],
      skipped: [],
    },
    KNOWN,
  );
  const r2Lines = report(r2Fail, 1, "node", { unreadable: 0, probes: 0 }).join("\n");
  assert.match(r2Lines, /no_workdir=5/u);
  assert.match(r2Lines, /stratum_bias=--observed/u);
  assert.match(r2Lines, /sample not representative/u);
  assert.equal(exitCode(r2Fail, 1), 1, "R-2 stratum bias exits non-zero");
});

void test("per-form saved_s and remaining_defer_s are reported and remaining defers ordered descending", () => {
  const timed = (
    argv: string,
    count: number,
    verdict: Verdict,
    pythonMs: number,
    engineMs = 0,
  ) => ({
    argv: argv.split(" "),
    count,
    row: { ...row(argv.split(" ")[0] ?? "", verdict), pythonMs, engineMs },
  });
  const forms = tally(
    {
      real: [
        timed("classify --size 1", 2, "answered equal", 2000, 200),
        timed("classify --size 2", 1, "deferred without writing", 500, 50),
        timed("policy --fast", 1, "answered equal", 1000, 100),
        timed("policy --slow", 3, "deferred without writing", 5000, 50),
      ],
      generated: [],
      skipped: [],
    },
    KNOWN,
  );
  const out = report(forms, 1, "node", { unreadable: 0, probes: 0 }).join("\n");
  assert.match(out, /classify:.*saved_s=3\.6 remaining_defer_s=0\.5/u);
  assert.match(out, /policy:.*saved_s=0\.9 remaining_defer_s=15\.0/u);
  assert.match(
    out,
    /remaining defers: policy remaining_defer_s=15\.0, classify remaining_defer_s=0\.5/u,
  );
});

void test("review fixes 1-6: exclusions, native floor, R-2 minimums, pattern/unparsed, unreadable/unscanned, and flag sanitization", () => {
  const timed = (argv: string, count: number, verdict: Verdict, extra: Partial<Row> = {}) => ({
    argv: argv.split(" "),
    count,
    row: { ...row(argv.split(" ")[0] ?? "", verdict), ...extra },
  });
  const tenDistinct = (cmd: string, countEach: number, verdict: Verdict = "answered equal") =>
    Array.from({ length: 10 }, (_, i) => timed(`${cmd} --size ${i}`, countEach, verdict));

  // 1. --help, -h, --self-check, and exit 2 usage errors leave numerator, denominator, and total_seen
  const helpInflated = tally(
    {
      real: [
        timed("policy --help", 80, "answered equal", { exit: 0 }),
        timed("policy -h", 10, "answered equal", { exit: 0 }),
        timed("policy --bad", 10, "answered equal", { exit: 2 }),
        ...tenDistinct("policy", 2, "deferred without writing"),
      ],
      generated: [],
      skipped: [],
    },
    KNOWN,
  );
  const helpOut = report(helpInflated, 1, "node", { unreadable: 0, probes: 0 }).join("\n");
  assert.match(helpOut, /native_observed=0\.0% native_lower_bound=0\.0%/u);
  assert.match(helpOut, /below native floor/u);
  assert.equal(exitCode(helpInflated, 1), 1, "--help and exit 2 never inflate native rate");

  // 2. --min-native-rate (default 0.80) rejects below floor with "below native floor"
  const belowFloor = tally(
    {
      real: [
        ...tenDistinct("policy", 1, "answered equal"),
        ...tenDistinct("policy", 1, "deferred without writing"),
      ],
      generated: [],
      skipped: [],
    },
    KNOWN,
  );
  assert.match(
    report(belowFloor, 1, "node", { unreadable: 0, probes: 0 }).join("\n"),
    /below native floor/u,
  );
  assert.equal(exitCode(belowFloor, 1), 1, "50% < 80% default floor fails");
  assert.equal(
    exitCode(belowFloor, 1, { minNativeRate: 0.5 }),
    0,
    "50% passes when --min-native-rate 0.5",
  );

  // 3. R-2 minimums: runnable_eligible >= 20 and >= 10 distinct shapes
  const tooFewCalls = tally(
    { real: [timed("policy", 1, "answered equal")], generated: [], skipped: [] },
    KNOWN,
  );
  assert.match(
    report(tooFewCalls, 1, "node", { unreadable: 0, probes: 0 }).join("\n"),
    /sample not representative/u,
  );
  assert.equal(exitCode(tooFewCalls, 1), 1, "single call fails R-2 minimums");

  // 4. pattern and unparsed count in pessimistic denominator and 15% bound, and are printed
  const droppedHeavy = tally(
    {
      real: tenDistinct("policy", 2, "answered equal"),
      generated: [],
      skipped: [
        { argv: ["policy"], count: 40, skip: "pattern" },
        { argv: ["policy"], count: 40, skip: "unparsed" },
      ],
    },
    KNOWN,
  );
  const droppedOut = report(droppedHeavy, 1, "node", { unreadable: 0, probes: 0 }).join("\n");
  assert.match(droppedOut, /native_lower_bound=20\.0%.*pattern=40 unparsed=40/u);
  assert.match(droppedOut, /sample not representative/u);
  assert.equal(exitCode(droppedHeavy, 1), 1, "pattern/unparsed fail R-1");

  // 5. unreadable transcripts or unscanned harnesses fail the run
  const good = tally(
    { real: tenDistinct("policy", 2, "answered equal"), generated: [], skipped: [] },
    KNOWN,
  );
  assert.equal(exitCode(good, 1), 0, "representative >= 20 calls and >= 10 distinct passes");
  assert.equal(exitCode(good, 1, { unreadable: 1 }), 1, "unreadable transcripts fail");
  assert.equal(exitCode(good, 1, { unscannedHarnesses: 1 }), 1, "unscanned harnesses fail");
  assert.match(
    report(good, 1, "node", { unreadable: 0, probes: 0, unscannedHarnesses: 1 }).join("\n"),
    /unscanned harnesses: 1; sample not representative/u,
  );

  // 6. stratum_bias prints only registered flag names (others --?) and stops at --
  const secretFlag = tally(
    {
      real: [
        ...tenDistinct("policy", 2, "answered equal"),
        {
          argv: ["policy", "--note", "-/home/secret/token", "--", "--observed"],
          count: 10,
          row: row("policy", "no working folder"),
        },
      ],
      generated: [],
      skipped: [],
    },
    KNOWN,
  );
  const secretOut = report(secretFlag, 1, "node", { unreadable: 0, probes: 0 }).join("\n");
  assert.equal(secretOut.includes("secret"), false, "secret value never printed");
  assert.match(secretOut, /stratum_bias=--\?,--note/u);
  assert.equal(secretOut.includes("--observed"), false, "flags after -- are ignored");
});

void test("excluded --help rows never count as pass", () => {
  const onlyHelp = tally(
    {
      real: [
        {
          argv: ["policy", "--help"],
          count: 30,
          row: { ...row("policy", "answered equal"), exit: 0 },
        },
      ],
      generated: [],
      skipped: [],
    },
    KNOWN,
  );
  const out = report(onlyHelp, 1, "node", { unreadable: 0, probes: 0 }).join("\n");
  assert.match(out, /policy:.*real too few calls/u);
  assert.equal(exitCode(onlyHelp, 1), 1, "form with only --help rows never passes");
});
