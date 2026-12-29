// Literal cases from the B4 report grammar table (rows A1-A5): orch_review_report.review_report_result
// with orch_review_adjudicate.parse_items. report.process.test.ts compares the same inputs with Python.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findingCounts, parseReviewReport, readReviewReport, validUnexecuted } from "./entry.ts";

const zero =
  "FINDINGS: regression-vs-base=0 security=0 data-loss=0 follow-up=0 accepted-risk=0 false-pass=0 hang=0 ci-fail=0 other=0";
const one =
  "FINDINGS: regression-vs-base=1 security=0 data-loss=0 follow-up=0 accepted-risk=0 false-pass=0 hang=0 ci-fail=0 other=0";
const unreadable = "pass a readable UTF-8 review file with --from-report";
const classes =
  "pass --finding-class CLASS or CLASS=COUNT (regression-vs-base, security, data-loss, follow-up, accepted-risk, false-pass, hang, ci-fail, other)";
const severity = "use FINDINGS: blocking=N important=N nit=N with non-negative counts";
const verdicts = "use VERDICT: clean|findings|regression|design-gap in --from-report";

const parse = (text: string | Uint8Array) =>
  parseReviewReport(typeof text === "string" ? Buffer.from(text, "utf8") : text);

type Shape = { counts: object; unexecuted: unknown[]; items: unknown[]; advisories: string[] };
const shape = (value: Shape) =>
  JSON.stringify([value.counts, value.unexecuted, value.items, value.advisories]);

function ok(text: string | Uint8Array, counts: Record<string, number>, extra: Partial<Shape> = {}) {
  const outcome = parse(text);
  assert.equal(outcome.kind, "report", JSON.stringify(outcome));
  assert.equal(
    shape(outcome),
    shape({ counts, unexecuted: [], items: [], advisories: [], ...extra }),
  );
}

function invalid(text: string | Uint8Array, message: string, example: string[], blocking = false) {
  const outcome = parse(text);
  assert.equal(outcome.kind, "invalid", JSON.stringify(outcome));
  assert.equal(outcome.message, message);
  assert.deepEqual(outcome.example, example);
  assert.equal(outcome.blocking, blocking);
  return outcome;
}

void test("A1 reads lines like Python text mode: chunked UTF-8, universal newlines, BOM kept", () => {
  const dup = "VERDICT: clean\nVERDICT: clean\n";
  const dupError = "use one VERDICT: line in --from-report";
  invalid(Buffer.from(`${dup}\xff\n`, "latin1"), unreadable, ["VERDICT: findings", one]);
  invalid(Buffer.concat([Buffer.from(dup), Buffer.from([0xe2, 0x82])]), dupError, [
    "VERDICT: clean",
    zero,
  ]);
  const pad = (size: number) => "a".repeat(size - dup.length);
  invalid(Buffer.from(`${dup}${pad(8191)}\xff`, "latin1"), unreadable, ["VERDICT: findings", one]);
  invalid(Buffer.from(`${dup}${pad(8192)}\xff`, "latin1"), dupError, ["VERDICT: clean", zero]);
  const held = "VERDICT: clean\n" + "a".repeat(8192 - 31) + "\nVERDICT: clean\r";
  assert.equal(Buffer.byteLength(held), 8192);
  invalid(Buffer.concat([Buffer.from(held), Buffer.from([0xff])]), unreadable, [
    "VERDICT: clean",
    zero,
  ]);
  invalid("\ufeffVERDICT: clean\n", verdicts, ["VERDICT: findings", one]);
  ok(
    "VERDICT: findings\rFINDINGS: security=2\r\nITEMS: F1:security F2:security:ci",
    { security: 2 },
    {
      items: [
        { finding_id: "F1", original_class: "security", original_reach: "real" },
        { finding_id: "F2", original_class: "security", original_reach: "ci" },
      ],
    },
  );
  invalid("VERDICT: clean\vVERDICT: clean\n", verdicts, ["VERDICT: findings", one]);
});

void test("A2 header lines: misplaced ITEMS and UNEXECUTED, ignored keys, duplicates", () => {
  const items = "use ITEMS: F1:class[:reach] at the start of a line";
  for (const line of [" ITEMS: F1:security", "ITEMS F1", "ITEMS\tF1: x", "ITEMS"])
    invalid(`VERDICT: findings\n${line}\n`, items, ["VERDICT: findings", one]);
  invalid(
    "\u3000UNEXECUTED: a\nVERDICT: clean\n",
    "use UNEXECUTED: item, item at the start of a line",
    ["VERDICT: findings", one],
  );
  ok("verdict: findings\n VERDICT: x\nVERDICT : y\nVERDICT : y\nITEMSX: z\nVERDICT:\tclean \n", {});
  invalid(
    "VERDICT: clean\nFINDINGS: none\nFINDINGS: none\n",
    "use one FINDINGS: line in --from-report",
    ["VERDICT: clean", zero],
  );
});

void test("A3 verdict and FINDINGS counts", () => {
  invalid("VERDICT: Clean\n", verdicts, ["VERDICT: findings", one]);
  for (const findings of ["none", "None", "NONE", ""]) {
    for (const itemsHeader of ["", "\nITEMS:"]) {
      const outcome = parse(`VERDICT: clean\nFINDINGS: ${findings}${itemsHeader}`);
      assert.equal(outcome.kind, "report", JSON.stringify(outcome));
      assert.equal(outcome.result, "clean");
      assert.deepEqual(outcome.counts, {});
      assert.deepEqual(outcome.items, []);
      assert.deepEqual(outcome.unexecuted, []);
    }
  }
  for (const token of ["blocking=x", "nit=1 nit=2", "blocking=+1", "important=", "nit"])
    invalid(`VERDICT: findings\nFINDINGS: ${token}\n`, severity, ["VERDICT: findings", one]);
  ok("VERDICT: findings\nFINDINGS: security=0 security=1_0 data-loss=+2 hang hang=2\n", {
    security: 10,
    "data-loss": 2,
    hang: 3,
  });
  for (const token of [
    "security=00",
    "security=-1",
    "bogus=1",
    "bogus=0",
    "security=1__0",
    "none security=1",
  ])
    invalid(`VERDICT: findings\nFINDINGS: ${token}\n`, classes, ["VERDICT: findings", one]);
  const sentence = (verdict: string, n: number) =>
    `hold review recording: FINDINGS: blocking=${n} needs a blocking class for each finding; ${verdict}keep blocking=${n} and add the matching CLASS=COUNT entries from regression-vs-base, security, data-loss, false-pass, hang, ci-fail`;
  invalid(
    "VERDICT: findings\nFINDINGS: blocking=2 security=1 other=1\n",
    sentence("", 2),
    ["VERDICT: findings", one],
    true,
  );
  invalid(
    "VERDICT: clean\nFINDINGS: blocking=1\n",
    sentence("use VERDICT: findings and ", 1),
    ["VERDICT: findings", one],
    true,
  );
  invalid(
    "VERDICT: clean\nFINDINGS: hang=2 follow-up=1 false-pass=1\n",
    "hold review recording: VERDICT: clean conflicts with blocking FINDINGS: false-pass=1 hang=2; correct the report to VERDICT: findings",
    ["VERDICT: findings", one],
    true,
  );
  const advisory =
    "advisory: severity counts are not added to classes; verify every important finding and edit FINDINGS: CLASS=COUNT to include it";
  ok(
    "VERDICT: findings\nFINDINGS: security=1 blocking=1 important=2\n",
    { security: 1 },
    { advisories: [advisory] },
  );
  const late = invalid(
    "VERDICT: clean\nFINDINGS: other=1 important=1\n",
    "use FINDINGS: with only follow-up or accepted-risk for VERDICT: clean",
    ["VERDICT: clean", zero],
  );
  assert.deepEqual(late.advisories, [advisory]);
  ok("VERDICT: findings\nFINDINGS: important=2 nit=1 blocking=0\n", { other: 2, "follow-up": 1 });
  ok("VERDICT: clean\nFINDINGS: nit=3 accepted-risk=1\n", { "accepted-risk": 1 });
  const missing = (result: string) =>
    `include FINDINGS: CLASS=COUNT ... for VERDICT: ${result}; use actual counts in ${one}`;
  invalid("VERDICT: findings\n", missing("findings"), ["VERDICT: findings", one]);
  invalid("VERDICT: findings\nFINDINGS: other=0\n", missing("findings"), [
    "VERDICT: findings",
    one,
  ]);
  invalid("VERDICT: regression\nFINDINGS: None\n", missing("regression"), [
    "VERDICT: regression",
    one,
  ]);
  ok("VERDICT: regression\n", {});
  ok("VERDICT: design-gap\nFINDINGS: other=0\n", {});
});

void test("A3.14 UNEXECUTED items are distinct, nonempty and printable", () => {
  ok(
    "VERDICT: clean\nUNEXECUTED: unit tests,  lint \n",
    {},
    { unexecuted: ["unit tests", "lint"] },
  );
  const error = "list distinct, nonempty item names in UNEXECUTED: item, item";
  for (const value of ["a, a", "a,,b", "", "a\x7f"])
    invalid(`VERDICT: clean\nUNEXECUTED: ${value}\n`, error, ["VERDICT: clean", zero]);
  assert.equal(validUnexecuted(["a", "b"]), true);
  for (const value of [[], ["a", "a"], ["a,b"], [" a"], [""], [1], "a"])
    assert.equal(validUnexecuted(value), false, JSON.stringify(value));
});

void test("A4 ITEMS ids, classes and counts", () => {
  const head = "VERDICT: findings\nFINDINGS: security=1 other=1\n";
  ok(
    `${head}ITEMS: a.b-c_1:security:contrived Z9:other\n`,
    { security: 1, other: 1 },
    {
      items: [
        { finding_id: "a.b-c_1", original_class: "security", original_reach: "contrived" },
        { finding_id: "Z9", original_class: "other", original_reach: "real" },
      ],
    },
  );
  const fix = "correct ITEMS: F1:class[:reach] in --from-report: ";
  invalid(`${head}ITEMS: F1:security F1:other\n`, `${fix}duplicate F1`, ["VERDICT: findings", one]);
  invalid(
    `${head}ITEMS: _F:security F2:bogus F3:other:maybe F4:security\n`,
    `${fix}invalid _F:security, invalid F2:bogus, invalid F3:other:maybe, other=0 expected 1`,
    ["VERDICT: findings", one],
  );
  invalid(`${head}ITEMS:\n`, `${fix}security=0 expected 1, other=0 expected 1`, [
    "VERDICT: findings",
    one,
  ]);
  invalid("VERDICT: clean\nITEMS: F1:hang\n", `${fix}hang=1 expected 0`, ["VERDICT: clean", zero]);
  ok(
    "VERDICT: findings\nFINDINGS: important=1\nITEMS: F1:other\n",
    { other: 1 },
    {
      items: [{ finding_id: "F1", original_class: "other", original_reach: "real" }],
    },
  );
});

void test("Unicode class counts parse while severity and UNEXECUTED retain their own checks", () => {
  ok("VERDICT: findings\nFINDINGS: security=\u0661\n", { security: 1 });
  for (const text of [
    "VERDICT: findings\nFINDINGS: blocking=\u0661 security=1\n",
    "VERDICT: clean\nUNEXECUTED: caf\u00e9\n",
  ])
    assert.equal(parse(text).kind, "defer", text);
  invalid("VERDICT: findings\nFINDINGS: security=\u0661 bogus\n", classes, [
    "VERDICT: findings",
    one,
  ]);
  invalid("VERDICT: findings\nFINDINGS: blocking=\u0661 nit=x\n", severity, [
    "VERDICT: findings",
    one,
  ]);
  invalid(
    "VERDICT: clean\nUNEXECUTED: caf\u00e9, \n",
    "list distinct, nonempty item names in UNEXECUTED: item, item",
    ["VERDICT: clean", zero],
  );
  assert.equal(parse(`VERDICT: findings\nFINDINGS: security=${"9".repeat(17)}\n`).kind, "defer");
});

void test("findingCounts matches _review_finding_counts for --finding-class values", () => {
  assert.deepEqual(findingCounts(["security", "security= 2", "hang=1"]), {
    kind: "counts",
    counts: { security: 3, hang: 1 },
  });
  assert.deepEqual(findingCounts(["security=0"]), { kind: "invalid", message: classes });
  assert.deepEqual(findingCounts(["security=\u0662"]), { kind: "counts", counts: { security: 2 } });
});

void test("readReviewReport expands ~ from HOME and reports unreadable paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-report-"));
  try {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "r.md"), "VERDICT: clean\n");
    assert.equal(readReviewReport("~/sub/r.md", `${dir}/`).kind, "report");
    for (const path of [join(dir, "sub"), join(dir, "missing.md")]) {
      const outcome = readReviewReport(path, dir);
      assert.equal(outcome.kind === "invalid" ? outcome.message : outcome.kind, unreadable);
    }
    assert.equal(readReviewReport("~other/r.md", dir).kind, "defer");
    assert.equal(readReviewReport("~/r.md", undefined).kind, "defer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
