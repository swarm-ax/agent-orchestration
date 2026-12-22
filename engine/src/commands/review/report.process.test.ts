// Differential tests: orch_review_report.review_report_result (with parse_items and
// _review_finding_counts) and Python text-mode line iteration are the reference. Every case runs
// through Python and TypeScript; a TypeScript `defer` is accepted only for non-ASCII input.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import {
  findingCounts,
  parseReviewReport,
  readReviewReport,
  REVIEW_FINDING_CLASSES,
} from "./entry.ts";
import type { ReportOutcome } from "./entry.ts";
import { textLines, Unreadable } from "./report-text.ts";
import { assertLinear, root } from "./turn-harness.process.test.ts";

const reference = String.raw`
import contextlib, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
report = orch._sibling_module("orch_review_report")
adjudicate = orch._sibling_module("orch_review_adjudicate")
rounds = orch._review_rounds

def parse(path):
    items, out = [], io.StringIO()
    with contextlib.redirect_stdout(out):
        try:
            result, counts, unexecuted = report.review_report_result(
                path, rounds._review_finding_counts, rounds.REVIEW_RESULTS, rounds.REVIEW_FINDING_CLASSES,
                rounds.REVIEW_NONBLOCKING_CLASSES, rounds.REVIEW_CAP_BLOCKING_CLASSES, items=items,
                parse_items=adjudicate.parse_items)
            value = ["report", result, counts, unexecuted, items]
        except report.ReportFormatError as exc:
            value = ["invalid", isinstance(exc, report.BlockingReportError), str(exc), list(exc.example)]
    return value + [out.getvalue().splitlines()]

def lines(path):
    seen = []
    try:
        with open(path, encoding="utf-8") as stream:
            for line in stream:
                seen.append(line)
    except UnicodeError:
        seen.append(None)
    return seen

def run(op):
    kind, *args = op
    if kind == "lines":
        return lines(args[0])
    if kind == "report":
        return parse(args[0])
    if kind == "counts":
        try:
            return ["counts", rounds._review_finding_counts(args[0])]
        except ValueError as exc:
            return ["invalid", str(exc)]
    raise ValueError(kind)

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

function python(ops: readonly unknown[], home: string): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: home, AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

function shape(outcome: ReportOutcome): unknown {
  if (outcome.kind === "report") {
    const { result, counts, unexecuted, items, advisories } = outcome;
    return ["report", result, counts, unexecuted, items, advisories];
  }
  if (outcome.kind === "invalid")
    return ["invalid", outcome.blocking, outcome.message, outcome.example, outcome.advisories];
  return ["defer"];
}

const nonAscii = (bytes: Uint8Array) => bytes.some((byte) => byte > 0x7f);

const literal = [
  "VERDICT: clean\n",
  "VERDICT: clean\nVERDICT: clean\n",
  "\ufeffVERDICT: clean\n",
  "VERDICT: findings\rFINDINGS: security=2\r\nITEMS: F1:security F2:security:ci",
  "VERDICT: clean\vVERDICT: clean\n",
  " ITEMS: F1:security\nVERDICT: findings\n",
  "VERDICT: findings\nITEMS\n",
  "\u3000UNEXECUTED: a\nVERDICT: clean\n",
  "VERDICT: findings\nFINDINGS: blocking=2 security=1 other=1\n",
  "VERDICT: clean\nFINDINGS: blocking=1\n",
  "VERDICT: clean\nFINDINGS: hang=2 follow-up=1 false-pass=1\n",
  "VERDICT: findings\nFINDINGS: security=1 blocking=1 important=2\n",
  "VERDICT: clean\nFINDINGS: other=1 important=1\n",
  "VERDICT: findings\nFINDINGS: important=2 nit=1 blocking=0\n",
  "VERDICT: findings\nFINDINGS: other=0\n",
  "VERDICT: regression\nFINDINGS: None\n",
  "VERDICT: design-gap\nFINDINGS: other=0\n",
  "VERDICT: findings\nFINDINGS: security=0 security=1_0 data-loss=+2 hang hang=2\n",
  "VERDICT: findings\nFINDINGS: security=1 other=1\nITEMS: _F:security F2:bogus F3:other:maybe F4:security\n",
  "VERDICT: clean\nUNEXECUTED: unit tests,  lint \n",
  "VERDICT: clean\nUNEXECUTED: a\u00a0, b\n",
  "VERDICT: findings\nFINDINGS: security=\u0661 bogus\n",
  "VERDICT:\u2003clean\u2003\nFINDINGS:\u00a0none\u00a0\n",
  "VERDICT: regression\nFINDINGS",
  "VERDICT",
  "VERDICT: clean\nUNEXECUTED",
  "",
  "VERDICT: findings\nFINDINGS: security=1\u00a0blocking=1\u3000important=1\n",
  "VERDICT: findings\nFINDINGS: bogus=0\n",
  "VERDICT : a\nVERDICT : b\nVERDICT: clean\n",
].map((text) => Buffer.from(text, "utf8"));

function chunked(): Buffer[] {
  const dup = "VERDICT: clean\nVERDICT: clean\n";
  const cases: Buffer[] = [];
  for (const offset of [8190, 8191, 8192, 8193, 16383, 16384]) {
    const pad = "a".repeat(offset - dup.length);
    cases.push(Buffer.from(`${dup}${pad}\xff\n`, "latin1"));
    const late = `VERDICT: clean\n${"b".repeat(9000)}\nVERDICT: clean\n`;
    const fill = Buffer.from("c".repeat(offset + 8192 - late.length));
    cases.push(Buffer.concat([Buffer.from(late), fill, Buffer.from([0xff])]));
  }
  for (const tail of [[0xe2, 0x82], [0xed, 0xa0], [0xf4, 0x90], [0xc0, 0x80], [0x80]])
    cases.push(Buffer.concat([Buffer.from("VERDICT: clean\nFINDINGS: x\n"), Buffer.from(tail)]));
  const held = "VERDICT: clean\n" + "a".repeat(8192 - 31) + "\nVERDICT: clean\r";
  cases.push(Buffer.concat([Buffer.from(held), Buffer.from([0xff])]));
  cases.push(Buffer.concat([Buffer.from(held), Buffer.from("\nx")]));
  const split = Buffer.from("VERDICT: clean\nVERDICT: clean\n" + "a".repeat(8192 - 32));
  const boundaries: [number[], number[]][] = [
    [[0xe2], [0x82, 0xac]],
    [[0xed, 0xa0], [0x80]],
    [[0xe0, 0x80], [0x80]],
    [[0xf0], [0x28]],
  ];
  for (const [head, tail] of boundaries)
    cases.push(Buffer.concat([split, Buffer.from(head), Buffer.from(tail), Buffer.from("\n")]));
  // An incomplete character before ED A0 fails in its own chunk.
  const incomplete = Buffer.from("VERDICT: clean\nVERDICT: clean\n" + "a".repeat(8192 - 33));
  cases.push(Buffer.concat([incomplete, Buffer.from([0xe2, 0xed, 0xa0, 0x80, 0x0a])]));
  // Line breaks at block boundaries: CRLF split in two, a lone CR, CR CR LF, a CR ending the file.
  cases.push(Buffer.from(`${"\n\r".repeat(8192)}VERDICT: clean\n`));
  const long = `VERDICT: clean\n${"a".repeat(16384 - 16)}`;
  for (const end of ["\r\nFINDINGS: x\n", "\r\r\nVERDICT: clean\n", "\r"])
    cases.push(Buffer.from(long + end));
  cases.push(Buffer.from(`${long.slice(0, -1)}\r\n\nVERDICT: clean\n`));
  return cases;
}

const numbers = [
  "0",
  "1",
  "2",
  "00",
  "+1",
  "-1",
  "1_0",
  "1__0",
  "_1",
  "x",
  "",
  "\u0663",
  "99999999999999999999",
];
const kinds = [...REVIEW_FINDING_CLASSES, "blocking", "important", "nit", "none", "NONE", "bogus"];
const token = fc.oneof(
  fc.constantFrom(...kinds),
  fc
    .tuple(fc.constantFrom(...kinds), fc.constantFrom(...numbers))
    .map(([kind, n]) => `${kind}=${n}`),
);
const item = fc
  .tuple(
    fc.constantFrom("F1", "F2", "_F", "a.b", "F1"),
    fc.constantFrom(...REVIEW_FINDING_CLASSES, "bogus"),
    fc.constantFrom("", ":real", ":ci", ":contrived", ":maybe"),
  )
  .map(([id, kind, reach]) => `${id}:${kind}${reach}`);
const space = fc.constantFrom(" ", "  ", "\t", "\u00a0", " \u3000");
const line = fc.oneof(
  fc
    .constantFrom("clean", "findings", "regression", "design-gap", "Clean", "", "findings x")
    .map((verdict) => `VERDICT: ${verdict}`),
  fc
    .tuple(fc.array(token, { maxLength: 4 }), space)
    .map(([tokens, gap]) => `FINDINGS:${gap}${tokens.join(gap)}`),
  fc.array(item, { maxLength: 4 }).map((items) => `ITEMS: ${items.join(" ")}`),
  fc
    .array(fc.constantFrom("a", "b", "", " a ", "a\x7f", "caf\u00e9", "a b"), {
      minLength: 1,
      maxLength: 3,
    })
    .map((items) => `UNEXECUTED: ${items.join(",")}`),
  fc.constantFrom(
    " ITEMS: F1:security",
    "ITEMS F1",
    "UNEXECUTED a",
    "verdict: clean",
    "VERDICT : clean",
    "ITEMS\tF1: x",
    "ITEMSX: y",
    "noise: text",
    "",
  ),
);
// One header of each kind in random order, mostly valid tokens, ITEMS often matching FINDINGS.
const validToken = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.tuple(
      fc.constantFrom(...REVIEW_FINDING_CLASSES),
      fc.constantFrom("", "=1", "=2", "=0"),
    ),
  },
  {
    weight: 2,
    arbitrary: fc.tuple(
      fc.constantFrom("blocking", "important", "nit"),
      fc.constantFrom("=0", "=1", "=2"),
    ),
  },
  {
    weight: 1,
    arbitrary: fc.tuple(
      fc.constantFrom("bogus", "security", "nit"),
      fc.constantFrom("=x", "=-1", ""),
    ),
  },
);
const reach = fc.constantFrom("", ":real", ":ci", ":contrived");
const structured = fc
  .record({
    verdict: fc.constantFrom(
      "clean",
      "findings",
      "regression",
      "design-gap",
      "clean",
      "findings",
      "Clean",
    ),
    findings: fc.option(fc.array(validToken, { maxLength: 4 })),
    items: fc.constantFrom("match", "match", "drop", "none", "extra"),
    reaches: fc.array(reach, { minLength: 8, maxLength: 8 }),
    unexecuted: fc.option(
      fc.array(fc.constantFrom("a", "b", "lint", "a b", ""), { minLength: 1, maxLength: 2 }),
    ),
    noise: fc.array(
      fc.constantFrom("noise: x", "", "## VERDICT", "- F1 security: y", "notes", "UNEXECUTED"),
      { maxLength: 2 },
    ),
    end: fc.constantFrom("\n", "\r\n", "\r"),
    seed: fc.integer({ min: 0, max: 1000 }),
  })
  .map((spec) => {
    const tokens = (spec.findings ?? []).map(([kind, n]) => kind + n);
    const owned = (spec.findings ?? []).flatMap(([kind, n]) =>
      has(kind) && n !== "=0" && !n.startsWith("=x")
        ? Array.from({ length: n === "=2" ? 2 : 1 }, () => kind)
        : [],
    );
    const ids =
      spec.items === "drop" ? owned.slice(1) : spec.items === "extra" ? [...owned, "hang"] : owned;
    const lines = [`VERDICT: ${spec.verdict}`, ...spec.noise];
    if (spec.findings) lines.push(`FINDINGS: ${tokens.join(" ")}`);
    if (spec.items !== "none")
      lines.push(
        `ITEMS: ${ids.map((kind, index) => `F${index}:${kind}${spec.reaches[index % 8]}`).join(" ")}`,
      );
    if (spec.unexecuted) lines.push(`UNEXECUTED: ${spec.unexecuted.join(", ")}`);
    const order = lines.map((text, index) => [((index + 1) * (spec.seed + 7)) % 13, text] as const);
    order.sort((a, b) => a[0] - b[0]);
    return Buffer.from(order.map(([, text]) => text + spec.end).join(""), "utf8");
  });
const has = (kind: string) => (REVIEW_FINDING_CLASSES as readonly string[]).includes(kind);
const invalidBytes = fc.constantFrom(
  [0xff],
  [0xed, 0xa0],
  [0xed, 0xa0, 0x80],
  [0xe0, 0x80],
  [0xe2],
  [0xf4, 0x90],
  [0xc2],
);
const corrupted = fc
  .tuple(
    fc.array(fc.tuple(line, fc.constantFrom("\n", "\r")), { minLength: 1, maxLength: 4 }),
    fc.integer({ min: 8180, max: 8200 }),
    invalidBytes,
    fc.array(fc.tuple(line, fc.constantFrom("\n", "\r")), { maxLength: 3 }),
  )
  .map(([before, offset, bad, after]) => {
    const head = Buffer.from(before.map(([text, end]) => text + end).join(""), "utf8");
    const pad = Buffer.from("p".repeat(Math.max(0, offset - head.length)));
    const tail = Buffer.from(after.map(([text, end]) => end + text).join(""), "utf8");
    return Buffer.concat([head, pad, Buffer.from(bad), tail]);
  });
const report = fc
  .array(fc.tuple(line, fc.constantFrom("\n", "\r\n", "\r", "\v", "\x85")), {
    minLength: 1,
    maxLength: 6,
  })
  .map((lines) => Buffer.from(lines.map(([text, end]) => text + end).join(""), "utf8"));

void test("review reports parse like review_report_result", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-report-"));
  try {
    const cases = [
      ...literal,
      ...chunked(),
      ...fc.sample(report, { numRuns: 800, seed: 617_4 }),
      ...fc.sample(corrupted, { numRuns: 200, seed: 617_5 }),
      ...fc.sample(structured, { numRuns: 1500, seed: 617_7 }),
    ];
    const paths = cases.map((bytes, index) => {
      const path = join(dir, `r${index}.md`);
      writeFileSync(path, bytes);
      return path;
    });
    const ops = [
      ...paths.map((path) => ["report", path]),
      ["report", join(dir, "missing.md")],
      ["report", dir],
    ];
    ops.push(["report", "~/r0.md"]);
    const expected = python(ops, `${dir}/`);
    let compared = 0;
    for (const [index, op] of ops.entries()) {
      const actual = shape(readReviewReport(String(op[1]), `${dir}/`));
      const bytes = cases[index];
      if (JSON.stringify(actual) === '["defer"]' && bytes !== undefined && nonAscii(bytes))
        continue;
      compared++;
      assert.equal(
        JSON.stringify(actual),
        JSON.stringify(expected[index]),
        `${op[1]}: ${bytes?.toString("latin1")}`,
      );
    }
    assert.ok(compared > ops.length * 0.7, `${compared} of ${ops.length} compared`);
    const split = python(
      paths.map((path) => ["lines", path]),
      `${dir}/`,
    );
    for (const [index, bytes] of cases.entries()) {
      const seen: (string | null)[] = [];
      try {
        for (const text of textLines(bytes)) seen.push(text);
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        seen.push(null);
      }
      assert.deepEqual(seen, split[index], bytes.toString("latin1"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("--finding-class values count like _review_finding_counts", () => {
  const values = [
    ["security", "security= 2", "hang=1"],
    ["security=0"],
    ["security=\t3\u00a0"],
    ["bogus"],
    ["other=1_000", "other"],
    ["security=", "hang=2"],
    ["security=\u0662"],
    ["security=1e3"],
  ];
  const expected = python(
    values.map((value) => ["counts", value]),
    tmpdir(),
  );
  for (const [index, value] of values.entries()) {
    const outcome = findingCounts(value);
    if (outcome.kind === "defer") {
      assert.ok(
        value.some((text) => nonAscii(Buffer.from(text))),
        String(value),
      );
      continue;
    }
    const actual =
      outcome.kind === "counts" ? ["counts", outcome.counts] : ["invalid", outcome.message];
    assert.equal(JSON.stringify(actual), JSON.stringify(expected[index]), String(value));
  }
});

void test("reading a review report takes linear time", () => {
  const kibibyte = 2 ** 10;
  const parsed = (bytes: Buffer, kind: string) => () =>
    assert.equal(parseReviewReport(bytes).kind, kind);
  assertLinear([
    [
      "a line of n KiB",
      (n) => parsed(Buffer.from(`VERDICT: clean\n${"x".repeat(n * kibibyte)}`), "report"),
      32 * kibibyte,
    ],
    [
      "a line of n KiB ended by a CRLF split across blocks",
      (n) =>
        parsed(
          Buffer.from(`VERDICT: clean\n${"x".repeat(n * kibibyte - 16)}\r\nFINDINGS: none\n`),
          "report",
        ),
      8 * kibibyte,
    ],
    [
      "n Ki short lines",
      (n) => parsed(Buffer.from("x\n".repeat(n * kibibyte)), "invalid"),
      kibibyte,
    ],
    [
      "a line of n KiB of CRs",
      (n) => parsed(Buffer.alloc(n * kibibyte, "\r"), "invalid"),
      2 * kibibyte,
    ],
    [
      "n Ki LF CR pairs split at every block",
      (n) => parsed(Buffer.from("\n\r".repeat(n * kibibyte)), "invalid"),
      2 * kibibyte,
    ],
  ]);
});
