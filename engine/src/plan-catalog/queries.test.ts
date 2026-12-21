import assert from "node:assert/strict";
import { test } from "node:test";

import { parseTable } from "./boundary.ts";
import { emptyItem, nextClock } from "./entry.ts";
import type { PlanItem, PlanState } from "./entry.ts";
import { importTable } from "./projection.ts";
import { blankIndentedHeadings, extractPlanRepo, lookupByRef } from "./queries.ts";

const clock = nextClock("test", 10);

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
