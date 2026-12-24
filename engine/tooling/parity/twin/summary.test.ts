// #617 twin replay T3a: the report by form (command and subcommand). Real distinct calls, real
// calls in all and generated calls are counted apart and judged apart: a form passes with at least
// the minimum of distinct compared calls, none diverged and none deferred but wrote. Skipped calls
// are counted by form and reason. A command `orch.py` does not name is the form `other`. The report
// holds only counts and fixed words, names the engine that ran, and says what the boxes leave out.
import assert from "node:assert/strict";
import test from "node:test";

import type { Row, Verdict } from "./replay.ts";
import { exitCode, formOf, report, tally } from "./summary.ts";

const row = (command: string, verdict: Verdict): Row => ({
  command,
  verdict,
  pinned: false,
  wrote: 0,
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
    },
  });
  assert.deepEqual(board.skipped, { variable: 2, pattern: 1, unparsed: 0 });
  assert.equal(forms.get("classify")?.real.distinct, 2);
  assert.equal(forms.get("classify")?.real.total, 4);
  assert.equal(forms.get("tick")?.generated.distinct, 1);
  assert.equal(forms.get("tick")?.real.distinct, 0);
  assert.deepEqual(forms.get("other")?.skipped, { variable: 0, pattern: 0, unparsed: 5 });
});

void test("each source of a form is judged apart, and too few compared calls never pass", () => {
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
  assert.deepEqual(report(forms, 2, "node", 3), [
    "twin replay: a form passes with at least 2 distinct compared calls, 0 diverged and 0 deferred but wrote; real and generated calls are judged apart",
    "engine: node",
    "unreadable transcripts: 3",
    "note: both sides run with AO_NO_DAEMON=1, in their own PID namespace, with only the paths the call names under /tmp and an empty runtime folder, so what needs the daemon or a live lock holder is not compared",
    "board: real 1 distinct of 4 calls (0 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 1 no working folder); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls",
    "classify: real 2 distinct of 4 calls (1 answered equal, 1 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 1 distinct; real pass, generated fail",
    "item handoff: real 1 distinct of 1 calls (0 answered equal, 0 deferred without writing, 1 deferred but wrote, 0 diverged, 0 no working folder); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real fail, generated too few calls",
    "item ready: real 2 distinct of 3 calls (1 answered equal, 0 deferred without writing, 0 deferred but wrote, 1 diverged, 0 no working folder); skipped 0 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real fail, generated too few calls",
    "policy: real 0 distinct of 0 calls (0 answered equal, 0 deferred without writing, 0 deferred but wrote, 0 diverged, 0 no working folder); skipped 1 with a variable, 0 with a pattern, 0 unparsed; generated 0 distinct; real too few calls, generated too few calls",
    "real: 1 pass, 2 fail, 2 too few calls; generated: 0 pass, 1 fail, 4 too few calls",
  ]);
  assert.match(
    report(forms, 1, "node", 0)[4] ?? "",
    /real too few calls/u,
    "no working folder is not compared",
  );
  assert.equal(report(forms, 1, "native", 0)[1], "engine: native", "the report names its engine");
  assert.equal(exitCode(forms, 2), 1, "a form fails on its real calls");
  const policy = tally(
    { real: [real("policy", 1, "answered equal")], generated: [], skipped: [] },
    KNOWN,
  );
  assert.equal(exitCode(policy, 1), 0, "a form passes and none fails");
  assert.equal(exitCode(policy, 2), 1, "no form passes: too few calls");
  assert.equal(exitCode(new Map(), 1), 1, "no form passes: no calls");
  const generated = tally(
    {
      real: [real("policy", 1, "answered equal")],
      generated: [{ argv: ["policy"], count: 1, row: row("policy", "diverged") }],
      skipped: [],
    },
    KNOWN,
  );
  assert.equal(exitCode(generated, 1), 0, "generated calls never fail the real report");
  const other = (verdict: Verdict) =>
    tally({ real: [real("no-such", 1, verdict)], generated: [], skipped: [] }, KNOWN);
  assert.equal(exitCode(other("deferred without writing"), 1), 1, "other alone never passes");
  const both = new Map([...policy, ...other("diverged")]);
  assert.equal(exitCode(both, 1), 1, "other still fails the report");
});
