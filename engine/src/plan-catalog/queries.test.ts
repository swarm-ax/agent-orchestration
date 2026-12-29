import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseTable } from "./boundary.ts";
import { emptyItem, nextClock } from "./entry.ts";
import type { PlanItem, PlanState } from "./entry.ts";
import { importTable } from "./projection.ts";
import {
  blankIndentedHeadings,
  extractPlanRepo,
  lookupByRef,
  validateItemMarkersNoBom,
  validateSingleCurrentState,
} from "./queries.ts";

const clock = nextClock("test", 10);
// Scan growth is checked as the ratio of the CPU time of an input to that of 1/SCAN_STEP of it. A linear scan costs
// about SCAN_STEP times as much, up to 3x that on the largest inputs (JIT and GC: 14x to 47x measured on cores pinned
// under 2x oversubscription). A quadratic scan that rescans the prefix per candidate costs 48x to 230x depending on the
// input, and 190x or more on its worst input in every run. The limit is the geometric middle of the worst linear run
// (47) and the weakest quadratic run (190).
const SCAN_STEP = 16;
const SCAN_RATIO_LIMIT = 95;
// The engine scans several times faster than Python, so the inputs are made SCAN_SCALE times larger than the sizes
// below (make(1 / SCAN_SCALE)) to keep the small side above timer and JIT noise.
const SCAN_SCALE = 4;
const SCAN_MIN_CPU_MS = 20;

function item(values: Record<string, string>): PlanItem {
  return {
    ...emptyItem(),
    fields: Object.fromEntries(
      Object.entries(values).map(([key, value]) => [key, { value, clock }]),
    ),
  };
}

void test("normalizeRef and lookupByRef match variants, Markdown links, and Repo: scoping", () => {
  assert.equal(lookupByRef({}, "#492").normalized?.key, "#492");
  assert.equal(lookupByRef({}, "pr-492").normalized?.key, "#492");
  assert.equal(
    lookupByRef({}, "[#42](https://github.com/org/repo/pull/42)").normalized?.key,
    "org/repo#42",
  );
  assert.equal(lookupByRef({}, "—").normalized, undefined);

  const state: PlanState = {
    "item-a": item({ state: "pending", item: "Bare", prIssue: "#492" }),
    "item-b": item({ state: "in progress", item: "Qualified", prIssue: "org/repo#492" }),
    "item-c": item({
      state: "pending",
      item: "Link",
      prIssue: "[#492](https://github.com/org/repo/pull/492)",
    }),
    "item-d": item({
      state: "pending",
      item: "Other",
      prIssue: "https://github.com/other/repo/pull/492",
    }),
  };
  assert.deepEqual(
    lookupByRef(state, "PR-492").matches.map((m) => m.id),
    ["item-a", "item-b", "item-c", "item-d"],
  );
  assert.deepEqual(
    lookupByRef(state, "org/repo#492").matches.map((m) => m.id),
    ["item-b", "item-c"],
  );
  assert.deepEqual(
    lookupByRef(state, "org/repo#492", undefined, "org/repo").matches.map((m) => m.id),
    ["item-a", "item-b", "item-c"],
  );
  assert.deepEqual(lookupByRef(state, "other/beta#492", undefined, "org/repo").matches, []);
  assert.deepEqual(
    lookupByRef(state, "ITEM-B").matches.map((m) => m.id),
    ["item-b"],
  );
});

void test("extractPlanRepo matches Python _plan_fields and ignores fenced examples", () => {
  assert.equal(extractPlanRepo("## Current state\nRepo:\n\x85- acme/widgets\n"), "acme/widgets");
  assert.equal(extractPlanRepo("## Current state\nRepo: Acme/Alpha\n"), "acme/alpha");
  assert.equal(extractPlanRepo("## Current state\n**Repo:** `acme/alpha`\n"), "acme/alpha");
  assert.equal(extractPlanRepo("# Plan\nRepo: acme/alpha\n\n## Current state\n"), "acme/alpha");
  assert.equal(
    extractPlanRepo("# Plan\n### Repository\n- acme/alpha\n\n## Current state\n"),
    "acme/alpha",
  );
  assert.equal(
    extractPlanRepo("## Current state\nRepo: acme/alpha\n```md\nRepo: other/beta\n```\n"),
    "acme/alpha",
  );
  assert.equal(extractPlanRepo("## Current state\n```md\nRepo: other/beta\n```\n"), undefined);
  assert.equal(
    extractPlanRepo("## Current state\nRepo: acme/alpha\nRepo: placeholder\n"),
    undefined,
  );
  assert.equal(
    extractPlanRepo("## Current state\nRepo: acme/alpha\nRepo: _other/beta\n"),
    undefined,
  );
  assert.equal(extractPlanRepo("## Current state\nRepo: acme/alpha\nRepo: acme/..\n"), undefined);
  assert.equal(extractPlanRepo("## Current state\nRepo: ac`me/alpha\n"), undefined);
  assert.equal(extractPlanRepo("## Current state\nRepo: `Acme/Alpha `\n"), undefined);
  const indented = [
    "# Plan",
    "## Current state",
    "Repo: acme/alpha",
    "  ## Later",
    "| ID | Item | State | PR / issue | Needs owner |",
    "| --- | --- | --- | --- | --- |",
    "| a | Row | pending | #42 | no |",
    "",
  ].join("\n");
  const table = parseTable(Buffer.from(blankIndentedHeadings(indented), "utf8"));
  assert.ok(table);
  assert.deepEqual(
    lookupByRef(
      importTable(table, clock),
      "acme/alpha#42",
      [...table.rows.keys()],
      extractPlanRepo(indented),
    ).matches.map((m) => m.id),
    ["a"],
  );
});

void test("spaced, tab, punctuation, prefix, Unicode, and range boundaries match Python", () => {
  for (const cell of [
    "acme/alpha #42\t- 2026",
    "acme/alpha #42 - 2026",
    "github.com/acme/alpha#42 - 2026",
    "github.com/acme/alpha #42 - 2026",
    "github.com/acme/alpha #42\t- 2026",
    "https://github.com/acme/alpha #42\t- 2026",
    "http://github.com/acme/alpha #42",
    "www.github.com/acme/alpha #42 - 2026",
    "https://www.github.com/acme/alpha #42",
    "(acme/alpha#42 - 2026)",
    "acme/alpha #42 - #45",
    "acme/alpha#42, acme/alpha#43",
    "(acme/alpha#42)",
    "acme/alpha#42.",
  ]) {
    const state = { "local-row": item({ state: "pending", item: "Work", prIssue: cell }) };
    assert.deepEqual(
      lookupByRef(state, "acme/alpha#42", ["local-row"], "other/beta").matches.map((m) => m.id),
      ["local-row"],
      cell,
    );
    assert.deepEqual(
      lookupByRef(state, "other/beta#42", ["local-row"], "other/beta").matches,
      [],
      cell,
    );
  }
  for (const literal of [
    "acme/alpha#42draft",
    "acme/alpha#42único",
    "acme/alpha#42\u1acf",
    "acme/alpha#42\u1ab0",
    "acme/alpha#42\u093e",
    "acme/alpha#42u\u0301nico",
    "acme/alpha#42-foo",
    "acme/alpha#42-#45",
    "acme/alpha#42–#45",
    "acme/alpha#42\u200b",
    "acme/alpha#42\ufeff",
  ]) {
    const state = { p: item({ state: "pending", item: "Work", prIssue: literal }) };
    assert.deepEqual(lookupByRef(state, "acme/alpha#42", ["p"], "acme/alpha").matches, [], literal);
    assert.deepEqual(lookupByRef(state, "#42", ["p"], "acme/alpha").matches, [], literal);
  }
});

void test("non-GitHub URLs, ports, spoofed hosts, and NBSP vs BOM/ZWSP match Python", () => {
  for (const cell of [
    "https://gitlab.example/acme/alpha/issues/42",
    "[#42](https://gitlab.example/acme/alpha/issues/42)",
    "https://github.com.evil.example/acme/alpha/issues/42",
    "https://evil.example/github.com/acme/alpha/issues/42",
    "https://gitlab.example:8443/acme/alpha #42",
    "https://gitlab/acme/alpha #42",
    "https://github.com.evil.example/acme/alpha #42",
    "https://gitlab.example/acme/alpha?labels[]=bug #42",
    "https://gitlab.example/acme/alpha?labels=bug,urgent #42",
    "https://gitlab.example/acme/alpha?labels[]=bug\t#42",
    "https://gitlab.example/acme/alpha?labels[] #42",
    "https://gitlab.example/acme/alpha?project=acme/alpha#42",
    "https://gitlab.example/acme/alpha?project=acme/alpha #42",
    "https://gitlab.example/acme/alpha?next=https://github.com/acme/alpha/issues/42",
    "[#42](https://gitlab.example/acme/alpha?project=acme/alpha#42)",
    "[#42](https://gitlab.example/acme/alpha?next=https://github.com/acme/alpha/issues/42)",
    "[#42](https://gitlab.example/acme/alpha?q=(1)&next=https://github.com/acme/alpha/issues/42)",
    '[acme/alpha#42](https://gitlab/team/app "Bug")',
    "[#42](https://gitlab.example/acme/alpha?project=acme/alpha #42)",
    "[issue](https://github.com/acme/alpha/issues/42",
    "[acme/alpha#42]()",
    '[acme/alpha#42](<> "Bug")',
    "[acme/alpha#42][external]",
    "[acme/alpha#42][]",
    "[acme/alpha#42]",
    "[bug\\] acme/alpha#42]",
    "[nested [a] acme/alpha#42]",
    "[issue]",
    "[fix `]` acme/alpha#42](https://gitlab/team/app)",
    "[fix ``]` `` acme/alpha#42](https://gitlab/team/app)",
    "[fix ` acme/alpha#42](https://gitlab/team/app)",
    "`foo [` [bar `]` acme/alpha#42](https://gitlab/team/app)",
    '[docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app)',
    '[docs](https://example.org "use ``") [fix ``]` `` acme/alpha#42](https://gitlab/team/app)',
    '[docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app) [ok](https://github.com/acme/alpha/issues/77)',
    '[unclosed [docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app)',
    '[outer [inner](https://example.org "use `") `]` acme/alpha#42](https://gitlab/team/app)',
    "[fix acme/alpha#42 [docs](https://x.com/docs](https://gitlab/team/app)",
    "[fix acme/alpha#42 [a](https://x.com/ b](https://gitlab/z)",
    '[fix acme/alpha#42 [a](https://x.com/ "b](https://gitlab/z)',
    "[fix acme/alpha#42 [a](<https://x.com b](https://gitlab/z)",
    "[fix acme/alpha#42 [a](https://x.com/(b](https://gitlab/z)",
    "[fix acme/alpha#42 [a](https://x.com/ b](https://gitlab/z) (c) d)",
    '[x](https://gitlab/q "a") [fix acme/alpha#42 [i](https://x.com/ q](https://gitlab/z)',
    "[link](https://github.com/acme/alpha/issues/42,)",
    "[link](https://github.com/acme/alpha/issues/42/..)",
    "https://github.com/acme/alpha/issues/42/%2e%2e/43",
    "https://github.com/acme/alpha/issues/42/..",
    "https://github.com/x/%2e%2e/acme/alpha/issues/42",
    "https://%67ithub.com/acme/alpha/issues/42",
    "[link](https://github.com/acme/alpha/issues/42/%2e%2e/43)",
    "github.com/acme/alpha#42draft",
    "github.com/acme/alpha#42-45",
    "github.com/acme/alpha#42\u1acf",
    "github.com/acme/alpha#42\u200b",
    "github.com/acme/alpha#42\ufeff",
  ]) {
    const state = { a: item({ state: "pending", item: "Work", prIssue: cell }) };
    assert.deepEqual(lookupByRef(state, "acme/alpha#42", ["a"], "other/beta").matches, [], cell);
    assert.deepEqual(lookupByRef(state, "other/beta#42", ["a"], "other/beta").matches, [], cell);
  }
  const ghRow = {
    a: item({
      state: "pending",
      item: "Work",
      prIssue: "[#42](https://github.com/acme/alpha/issues/42)",
    }),
  };
  for (const badQ of [
    "https://gitlab.example/acme/alpha/issues/42",
    "[link](https://github.com/acme/alpha/issues/42,)",
    "[link](https://github.com/acme/alpha/issues/42/..)",
    "https://github.com/acme/alpha/issues/42/..",
    "https://github.com/acme/alpha/issues/42/%2e%2e/43",
    "https://%67ithub.com/acme/alpha/issues/42",
  ]) {
    assert.deepEqual(lookupByRef(ghRow, badQ, ["a"], "other/beta").matches, [], badQ);
  }
  assert.deepEqual(
    lookupByRef(
      {
        a: item({
          state: "pending",
          item: "Work",
          prIssue: "https://github.com/acme/alpha/issues/42/%2e%2e/43",
        }),
      },
      "acme/alpha#43",
      ["a"],
      "other/beta",
    ).matches,
    [],
  );
  for (const cell of [
    "https://github.com/acme/alpha/issues/42",
    "https://github.com/acme/alpha/issues/42,",
    "[#42](https://www.github.com/acme/alpha/pull/42)",
    '[issue](https://github.com/acme/alpha/issues/42 "Title")',
    "github.com/acme/alpha/issues/42?q=1#issuecomment-1",
    "[WIP] acme/alpha#42",
    "[fix `]` issue](https://github.com/acme/alpha/issues/42)",
    '[docs](https://example.org "use `") [fix `]` issue](https://github.com/acme/alpha/issues/42)',
    "`[a` acme/alpha#42",
  ]) {
    const state = { a: item({ state: "pending", item: "Work", prIssue: cell }) };
    assert.deepEqual(
      lookupByRef(state, "acme/alpha#42", ["a"], "other/beta").matches.map((m) => m.id),
      ["a"],
      cell,
    );
  }
  assert.deepEqual(
    lookupByRef(
      {
        a: item({
          state: "pending",
          item: "Work",
          prIssue:
            '[docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app) [ok](https://github.com/acme/alpha/issues/77)',
        }),
      },
      "acme/alpha#77",
      ["a"],
      "other/beta",
    ).matches.map((m) => m.id),
    ["a"],
  );
  assert.deepEqual(
    lookupByRef(
      ghRow,
      "[fix `]` issue](https://github.com/acme/alpha/issues/42)",
      ["a"],
      "other/beta",
    ).matches.map((m) => m.id),
    ["a"],
  );
  for (const [cell, extraRef] of [
    ["acme/alpha other/beta#15 #42", "other/beta#15"],
    ["acme/alpha [x] #42", undefined],
    ["acme/alpha [link](https://github.com/other/beta/issues/15) #42", "other/beta#15"],
  ] as const) {
    const state = { a: item({ state: "pending", item: "Work", prIssue: cell }) };
    assert.deepEqual(lookupByRef(state, "acme/alpha#42", ["a"], "other/beta").matches, [], cell);
    assert.deepEqual(
      lookupByRef(state, "other/beta#42", ["a"], "other/beta").matches.map((m) => [
        m.id,
        m.matchedRef,
      ]),
      [["a", "#42"]],
      cell,
    );
    if (extraRef !== undefined) {
      assert.deepEqual(
        lookupByRef(state, extraRef, ["a"], "other/beta").matches.map((m) => m.id),
        ["a"],
        cell,
      );
    }
  }
  for (const cell of [
    "https://github.com/acme/alpha #42 #99",
    "https://github.com/acme/alpha/issues/42 #99",
    "https://gitlab.example/acme/alpha (see #99)",
    "https://gitlab.example/acme/alpha, #99",
  ]) {
    const state = { a: item({ state: "pending", item: "Work", prIssue: cell }) };
    assert.deepEqual(
      lookupByRef(state, "other/beta#99", ["a"], "other/beta").matches.map((m) => m.id),
      ["a"],
      cell,
    );
  }
  assert.equal(extractPlanRepo("## Current state\nRepo: other/beta\u00a0\n"), "other/beta");
  assert.equal(extractPlanRepo("## Current state\nRepo: acme/alpha\u00a0\n"), "acme/alpha");
  assert.equal(extractPlanRepo("## Current state\nRepo: acme/alpha\ufeff\n"), undefined);
  assert.equal(extractPlanRepo("## Current state\nRepo: acme/alpha\u200b\n"), undefined);
  assert.deepEqual(
    lookupByRef(
      { a: item({ state: "pending", item: "Work", prIssue: "acme/alpha#42" }) },
      "#42",
      ["a"],
      extractPlanRepo("## Current state\nRepo: other/beta\u00a0\n"),
    ).matches,
    [],
  );
  assert.deepEqual(
    lookupByRef(
      { a: item({ state: "pending", item: "Work", prIssue: "#42" }) },
      "acme/alpha#42",
      ["a"],
      extractPlanRepo("## Current state\nRepo: acme/alpha\u00a0\n"),
    ).matches.map((m) => m.id),
    ["a"],
  );
  const cpuMs = (sample: string) => {
    const start = process.threadCpuUsage();
    const ids = lookupByRef(
      { a: item({ state: "pending", item: "Work", prIssue: sample }) },
      "acme/alpha#42",
      ["a"],
      "other/beta",
    ).matches.map((m) => m.id);
    const used = process.threadCpuUsage(start);
    return { ms: (used.user + used.system) / 1000, ids };
  };
  // Interleave the small and full scans and take the best of three thread CPU samples for each size.
  const measure = (full: string, small: string) => {
    let fullMs = Infinity;
    let smallMs = Infinity;
    let ids: string[] = [];
    for (let run = 0; run < 3; run++) {
      smallMs = Math.min(smallMs, cpuMs(small).ms);
      const scanned = cpuMs(full);
      fullMs = Math.min(fullMs, scanned.ms);
      ids = scanned.ids;
    }
    return { fullMs, smallMs, ids };
  };
  const cases = [
    [() => '[issue](https://github.com/acme/alpha/issues/42 "Title")', ["a"]],
    [() => '[issue](https://github.com/acme/alpha/issues/42 "a)b")', ["a"]],
    [() => "[issue](https://github.com/acme/alpha/issues/42", []],
    [() => "[#42](https://gitlab.example/acme/alpha?project=acme/alpha #42)", []],
    [(size: number) => "[".repeat(5000 / size), []],
    [(size: number) => "[".repeat(5000 / size) + "]", []],
    [(size: number) => "[a](x ".repeat(1000 / size), []],
    [(size: number) => "[x](<".repeat(8000 / size), []],
    [(size: number) => "[x](<".repeat(8000 / size) + ">", []],
    [(size: number) => "[x](a".repeat(8000 / size), []],
    [(size: number) => "[x](a".repeat(8000 / size) + ")", []],
    [(size: number) => "[x](a()".repeat(8000 / size), []],
    [(size: number) => "[x](a (".repeat(4000 / size) + ")", []],
    [(size: number) => "[x](a".repeat(32000 / size) + " ".repeat(32000 / size) + "z", []],
    [(size: number) => "[x](a (".repeat(32000 / size) + ")" + " ".repeat(32000 / size) + "z", []],
    [(size: number) => "[x] ".repeat(4000 / size), []],
    [(size: number) => "`".repeat(20000 / size), []],
    [(size: number) => "[`".repeat(8000 / size) + "]", []],
    [(size: number) => "[[".repeat(8000 / size), []],
    [(size: number) => "[a".repeat(8000 / size) + "]", []],
    [(size: number) => '[a](x "`") '.repeat(2000 / size) + "[b `c`]", []],
    [(size: number) => "[fix [a](https://x.com/ ".repeat(4000 / size) + "](https://gitlab/z)", []],
    [(size: number) => "[fix [a](https://x.com/ b".repeat(4000 / size) + "]", []],
    [
      (size: number) => "[fix [a](https://x.com/ ".repeat(4000 / size) + ")".repeat(4000 / size),
      [],
    ],
    [(size: number) => "a/b#1 ".repeat(64000 / size), []],
    [(size: number) => "github.com/a/b#1 ".repeat(32000 / size), []],
    [(size: number) => "https://gitlab/a/b ".repeat(32000 / size), []],
    [(size: number) => "https://example.com/" + ")".repeat(40000 / size), []],
    [(size: number) => "https://example.com/" + "]".repeat(40000 / size), []],
    [(size: number) => "https://example.com/" + "}".repeat(40000 / size), []],
  ] as const;
  // Untimed warm-up, so that the JIT has compiled the scanner before the first timed scan.
  for (const [make] of cases) {
    cpuMs(make(8 / SCAN_SCALE));
    cpuMs(make(8 / SCAN_SCALE));
  }
  for (const [make, expected] of cases) {
    const sample = make(1 / SCAN_SCALE);
    const { fullMs, smallMs, ids } = measure(sample, make(SCAN_STEP / SCAN_SCALE));
    assert.deepEqual(ids, [...expected], sample.slice(0, 40));
    // One ratio, at most 6 scans per input, no retry. Inputs too cheap to time are not checked.
    if (fullMs >= SCAN_MIN_CPU_MS) {
      const ratio = fullMs / Math.max(smallMs, SCAN_MIN_CPU_MS / SCAN_STEP);
      assert.ok(
        ratio < SCAN_RATIO_LIMIT,
        `${SCAN_STEP}x the input took ${ratio.toFixed(1)}x the CPU on ${sample.slice(0, 40)}`,
      );
    }
  }
});

const D3_STEP = 16;
const D3_RATIO_LIMIT = 45;

void test("plan with repeated reference and long definition is read in linear time", () => {
  const dir = mkdtempSync(join(tmpdir(), "orch-d3-scale-"));
  const writePlan = (size: number): string => {
    const path = join(dir, `d3_scale_${size}.md`);
    const content = [
      "# Plan",
      "",
      "## Current state",
      "Repo: other/beta",
      "<!-- orch:items:start -->",
      "| ID | Item | State | PR / issue | Needs owner | Depends on | Notes | Threads |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      `| a | Work | pending | ${"[x] ".repeat(4000 * size)} | no | | | |`,
      "<!-- orch:items:end -->",
      "",
      `[x]: https://gitlab/team/${"a".repeat(4000 * size)}`,
      "",
    ].join("\n");
    writeFileSync(path, content, "utf8");
    return path;
  };
  const scan = (path: string): number => {
    const start = process.threadCpuUsage();
    const bytes = readFileSync(path);
    const text = bytes.toString("utf8");
    validateItemMarkersNoBom(text);
    validateSingleCurrentState(text);
    const table = parseTable(Buffer.from(blankIndentedHeadings(text), "utf8"));
    assert.ok(table);
    const defaultRepo = extractPlanRepo(text);
    const matches = lookupByRef(
      importTable(table, clock),
      "acme/alpha#42",
      [...table.rows.keys()],
      defaultRepo,
    ).matches;
    const used = process.threadCpuUsage(start);
    assert.deepEqual(matches, []);
    return (used.user + used.system) / 1000;
  };
  try {
    const smallPath = writePlan(1);
    const fullPath = writePlan(D3_STEP);
    let smallMs = Infinity;
    let fullMs = Infinity;
    for (let run = 0; run < 3; run += 1) {
      smallMs = Math.min(smallMs, scan(smallPath));
      fullMs = Math.min(fullMs, scan(fullPath));
      if (fullMs > 1000) break;
    }
    assert.ok(fullMs < 1000, `d3 plan read used ${(fullMs / 1000).toFixed(3)}s CPU: not linear`);
    if (fullMs >= SCAN_MIN_CPU_MS) {
      const ratio = fullMs / Math.max(smallMs, 0.1);
      assert.ok(
        ratio < D3_RATIO_LIMIT,
        `${D3_STEP}x the d3 plan took ${ratio.toFixed(1)}x the CPU`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
